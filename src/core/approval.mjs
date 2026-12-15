// 可信 Approval Provider（2026-12-15 第二轮安全修复）。
//
// 原则：MCP Tool Call 的参数是模型可填的，所以「approved: true」绝不能作为人工批准证明。
// 审批只能来自受信任的运行环境注入的 Approval Provider（CLI 人工 --approved、测试注入的 broker、
// 或 Workflow 运行时的本地策略）。没有 Provider 时对 approval != none 的能力 fail closed。
//
// 审批绑定操作内容：capabilityId + providerType + inputHash + workspaceId + approvalPolicy + 时间窗；
// 一次性凭证（singleUse）用后核销，重放/过期/改输入一律拒绝。
import crypto from 'node:crypto';

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

export function hashInput(input) {
  return crypto.createHash('sha256').update(stableStringify(input ?? {})).digest('hex');
}

function approvalError(code, message) {
  const err = new Error(`${code}:${message}`);
  err.code = code;
  err.retryable = false;
  return err;
}

/**
 * 审批凭证账本：签发、核销（校验绑定内容/有效期/一次性/防重放）、撤销。
 * 纯本地内存，不落盘；token 用 24 字节随机数，不可预测。
 */
export function createApprovalBroker({ now = () => Date.now(), defaultTtlMs = 120_000 } = {}) {
  const grants = new Map();
  return {
    issue({ capabilityId, providerType, input, workspaceId = null, approvalPolicy = null, ttlMs = defaultTtlMs, singleUse = true }) {
      const token = crypto.randomBytes(24).toString('hex');
      const issuedAt = now();
      const grant = {
        token,
        capabilityId,
        providerType,
        inputHash: hashInput(input),
        workspaceId: workspaceId ?? null,
        approvalPolicy,
        issuedAt,
        expiresAt: issuedAt + (Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : defaultTtlMs),
        singleUse,
        used: false,
      };
      grants.set(token, grant);
      return { ...grant };
    },
    consume(token, { capabilityId, providerType, input, workspaceId = null, approvalPolicy = null }) {
      const grant = grants.get(token);
      if (!grant) throw approvalError('APPROVAL_INVALID', 'unknown approval token');
      if (grant.singleUse && grant.used) throw approvalError('APPROVAL_REPLAYED', 'approval token already used');
      if (now() > grant.expiresAt) throw approvalError('APPROVAL_EXPIRED', 'approval token expired');
      if (grant.capabilityId !== capabilityId) throw approvalError('APPROVAL_INVALID', `capability mismatch: ${grant.capabilityId} != ${capabilityId}`);
      if (grant.providerType !== providerType) throw approvalError('APPROVAL_INVALID', 'provider mismatch');
      if ((grant.workspaceId ?? null) !== (workspaceId ?? null)) throw approvalError('APPROVAL_INVALID', 'workspace mismatch');
      if (grant.approvalPolicy !== null && approvalPolicy !== null && grant.approvalPolicy !== approvalPolicy) {
        throw approvalError('APPROVAL_INVALID', 'approval policy mismatch');
      }
      if (grant.inputHash !== hashInput(input)) throw approvalError('APPROVAL_INPUT_MISMATCH', 'input changed after approval');
      if (grant.singleUse) grant.used = true;
      return { ...grant };
    },
    revoke(token) {
      return grants.delete(token);
    },
    size() {
      return grants.size;
    },
  };
}

/** 默认：没有可信审批渠道 → 一律拒绝。 */
export function createDenyApprovalProvider(reason = '没有可信审批来源') {
  return {
    name: 'deny',
    async authorize() {
      return { ok: false, required: true, reason };
    },
  };
}

/**
 * CLI 人工确认：只有用户在命令行显式加 --approved 才放行。
 * 请求时按当前 capability + input 现签一张一次性凭证并立即核销（同样经过绑定校验）。
 */
export function createCliApprovalProvider({ approved = false, broker = createApprovalBroker(), ttlMs } = {}) {
  return {
    name: 'cli',
    async authorize({ capability, input, context, policy }) {
      if (approved !== true) return { ok: false, reason: 'CLI 未加 --approved（需要人工确认）' };
      const providerType = capability.provider?.type ?? 'native';
      const workspaceId = context?.workspaceId ?? null;
      const grant = broker.issue({ capabilityId: capability.id, providerType, input, workspaceId, approvalPolicy: policy, ...(ttlMs ? { ttlMs } : {}) });
      broker.consume(grant.token, { capabilityId: capability.id, providerType, input, workspaceId, approvalPolicy: policy });
      return { ok: true, approvalId: grant.token.slice(0, 8) };
    },
  };
}

/**
 * 预签发凭证的 Provider：调用方先用 broker.issue() 签发绑定具体能力+输入的 token，再交到这里。
 * 输入被改、过期、重复使用都会在 broker.consume 里被拒。
 */
export function createBrokerApprovalProvider({ broker, tokens = [] }) {
  return {
    name: 'broker',
    async authorize({ capability, input, context, policy }) {
      const providerType = capability.provider?.type ?? 'native';
      const workspaceId = context?.workspaceId ?? null;
      let last = null;
      for (const token of tokens) {
        try {
          const grant = broker.consume(token, { capabilityId: capability.id, providerType, input, workspaceId, approvalPolicy: policy });
          return { ok: true, approvalId: grant.token.slice(0, 8) };
        } catch (error) {
          last = error;
        }
      }
      return { ok: false, reason: last?.message ?? 'no matching approval grant' };
    },
  };
}

/**
 * Workflow 运行时的可信本地策略：
 *   - 本地文件边界内的能力（native / llm，effects 不含 external.write）由 Runtime 的写边界检查约束，放行；
 *   - 外部写操作（MCP 工具或 effects 含 external.write）不放行，必须有真实审批来源。
 */
export function createPolicyApprovalProvider() {
  return {
    name: 'local-policy',
    async authorize({ capability }) {
      const providerType = capability.provider?.type ?? 'native';
      const effects = capability.effects ?? [];
      const externalWrite = providerType === 'mcp' || effects.includes('external.write');
      if (!externalWrite) return { ok: true, approvalId: 'local-policy' };
      return { ok: false, required: true, reason: '外部写操作需要可信审批来源' };
    },
  };
}
