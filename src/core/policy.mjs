// boundary 规则表：boundary 不是标签，是执行期真的会挡人的规矩。
// 规则两件事：这种东西准不准写、准写的话只能写进哪个目录（ctx 里对应键）。
// effect 是另一件事：这一步碰什么（纯计算 / 文件 / 网络），决定重试要不要花钱、要不要计量。
// 能力声明必须自报 writes:boolean 与 effect，跟规则不一致就 BOUNDARY_VIOLATION / CONTRACT_MISSING。

const RULES = {
  observe: { canWrite: false },
  transform: { canWrite: false },
  produce: { canWrite: true, onlyInside: 'stagingDir' },
  verify: { canWrite: false },
  // 交付：默认落成品区；给了工作区内路径时落工作区（两者都算「交出去」，但都必须有明确根）
  commit: { canWrite: true, onlyInside: ['outputDir', 'workshopDir'] },
  // 整理：在工作区授权根内搬动 / 回收文件。
  //   - 只碰 workshopDir（不能碰 staging、不能碰 output）；
  //   - 删除必须是可恢复的（进 .my-workshop/trash），所以允许写工作区；
  //   - 不可重复执行：move 重复一次就是把同一个文件又搬一次（目标被覆盖、源可能没了）。
  organize: { canWrite: true, onlyInside: 'workshopDir', notRepeatable: true },
};

// pure 只算不动；fs 碰文件系统；net 走网络（调模型、下载）。
const EFFECTS = new Set(['pure', 'fs', 'net']);

export function hasBoundary(boundary) {
  return Object.hasOwn(RULES, boundary);
}

/**
 * 重复执行这一步安不安全。
 * commit 不安全：它会把东西落到成品区，重复一次就是覆盖一次成品。
 * organize 也不安全：move 重复一次就是把同一个文件再搬一次（目标被覆盖、源可能已经没了）。
 * produce 写的是暂存区，内容由输入决定，重复写同一条是安全的；net 重复只是费钱。
 */
export function isRepeatable(boundary) {
  return RULES[boundary]?.notRepeatable !== true && boundary !== 'commit';
}

/** 注册期检查：boundary / writes / effect 三者必须自洽。 */
export function checkDeclaration(id, boundary, writes, effect) {
  const rule = RULES[boundary];
  if (!rule) throw new Error(`BOUNDARY_VIOLATION:${id}:未知 boundary ${boundary}`);
  if (!EFFECTS.has(effect)) {
    throw new Error(`CAPABILITY_CONTRACT_MISSING:effect=${effect}`);
  }
  if (rule.canWrite && writes !== true) {
    throw new Error(`BOUNDARY_VIOLATION:${id}:${boundary} 必须写，writes 却是 ${writes}`);
  }
  if (!rule.canWrite && writes !== false) {
    throw new Error(`BOUNDARY_VIOLATION:${id}:${boundary} 不许写，writes 却是 ${writes}`);
  }
  // commit 必然碰文件，声明成 pure / net 都是自相矛盾
  if (boundary === 'commit' && effect !== 'fs') {
    throw new Error(`BOUNDARY_VIOLATION:${id}:commit 的 effect 必须是 fs，却是 ${effect}`);
  }
}

/** 执行期检查：写能力必须真的拿到它被允许写的那个目录，拿不到就别跑。 */
export function checkContext(id, boundary, writes, ctx) {
  const rule = RULES[boundary];
  if (!rule) throw new Error(`BOUNDARY_VIOLATION:${id}:未知 boundary ${boundary}`);
  if (writes !== rule.canWrite) {
    throw new Error(`BOUNDARY_VIOLATION:${id}:writes=${writes} 与 boundary ${boundary} 不符`);
  }
  if (rule.onlyInside) {
    const keys = Array.isArray(rule.onlyInside) ? rule.onlyInside : [rule.onlyInside];
    const usable = keys.some((key) => typeof ctx?.[key] === 'string' && ctx[key] !== '');
    if (!usable) throw new Error(`BOUNDARY_VIOLATION:${id}:ctx 缺少 ${keys.join('、')}`);
  }
}

/** 给能力用的：它被允许写的目录名（可能多个；observe/transform/verify 返回 null）。 */
export function writableDirOf(boundary) {
  return RULES[boundary]?.onlyInside ?? null;
}

// ---------------- 统一 Capability 策略（2026-12-15 重构；第二轮：可信审批 + 完整 Exposure） ----------------

/**
 * 重试判定：看 idempotency（外部副作用是否安全重复），而不是只看异常。
 *   idempotent       → 可重试（LLM 推理只多花一次调用，无外部副作用）
 *   non_idempotent   → 不自动重试（commit / organize / 外部写）
 *   unknown          → 不自动重试（未声明只读的远程工具；先确认结果，不盲目重发）
 */
export function isRetryableCapability(capability) {
  if (!capability) return false;
  const idem = capability.idempotency;
  if (idem === 'idempotent') return true;
  if (idem === 'non_idempotent' || idem === 'unknown') return false;
  return isRepeatable(capability.boundary);
}

function policyError(code, id, detail = '') {
  const err = new Error(`${code}:${id}${detail ? `（${detail}）` : ''}`);
  err.code = code;
  err.retryable = false;
  return err;
}

/**
 * Exposure 执行期强制检查（与 capability_list 的过滤同一份规则）：
 *   direct   直接调用允许 / Workflow 允许 / 内部允许
 *   workflow 直接调用拒绝 / Workflow 允许 / 内部允许
 *   internal 直接调用拒绝 / Workflow 默认拒绝 / 内部允许（ctx.internal === true）
 * mode 来自 ctx.invokeMode（direct 默认 / workflow / internal）；internal 是可信运行上下文标记，
 * 不能由 Workflow JSON、MCP 参数或 CLI 用户输入设置。
 */
export function checkExposure(capability, ctx = {}) {
  if (ctx.internal === true) return;
  const exposure = capability.exposure ?? 'direct';
  const mode = ctx.invokeMode ?? 'direct';
  if (mode === 'workflow') {
    if (exposure === 'internal') throw policyError('CAPABILITY_NOT_EXPOSED', capability.id, 'internal 不能通过 Workflow 调用');
    return;
  }
  if (exposure !== 'direct') throw policyError('CAPABILITY_NOT_EXPOSED', capability.id, `${exposure} 不能直接调用`);
}

/**
 * Approval 检查（异步，因为可信审批来源可能需要交互/IO）。
 *   approval=none → 放行；
 *   其它 → 必须由受信任运行环境注入 ctx.approvalProvider（不是模型参数、不是 MCP Annotation）。
 *   没有 Provider → APPROVAL_REQUIRED（fail closed）；Provider 拒绝 → APPROVAL_DENIED。
 * 两种错误都标 retryable=false：审批失败不能被当成可重试错误。
 */
export async function checkApproval(capability, input = {}, ctx = {}) {
  const mode = capability.approval ?? 'none';
  if (mode === 'none') return;
  const provider = ctx.approvalProvider;
  if (!provider || typeof provider.authorize !== 'function') {
    throw policyError('APPROVAL_REQUIRED', capability.id, `approval=${mode}；没有可信审批来源`);
  }
  let verdict;
  try {
    verdict = await provider.authorize({ capability, input, context: ctx, policy: mode });
  } catch (error) {
    throw policyError('APPROVAL_DENIED', capability.id, String(error?.message ?? error));
  }
  if (!verdict || verdict.ok !== true) {
    const code = verdict?.required === true ? 'APPROVAL_REQUIRED' : 'APPROVAL_DENIED';
    throw policyError(code, capability.id, verdict?.reason ?? '审批被拒绝');
  }
}

/**
 * 统一策略评估：直接调用（invokeCapability）与 Workflow Step（runner）走同一个入口。
 * 顺序：Exposure → 合同自洽 → Approval → 写边界上下文。
 */
export async function evaluatePolicy({ capability, input = {}, ctx = {}, mode } = {}) {
  if (!capability) throw new Error('POLICY_NO_CAPABILITY');
  const invokeMode = mode ?? ctx.invokeMode ?? 'direct';
  const scoped = { ...ctx, invokeMode };
  checkExposure(capability, scoped);
  checkUnifiedDeclaration(capability);
  await checkApproval(capability, input, scoped);
  checkContext(capability.id, capability.boundary, capability.writes, scoped);
}

/**
 * 统一声明校验：boundary / writes / writeScope / effects 之间必须自洽（注册期与运行期都查）。
 */
export function checkUnifiedDeclaration(capability) {
  const id = capability.id;
  const boundary = capability.boundary;
  const writes = capability.writes === true;
  const scope = capability.writeScope ?? 'none';
  const effects = Array.isArray(capability.effects) ? capability.effects : [];

  if (writes && scope === 'none') throw new Error(`BOUNDARY_VIOLATION:${id}:writes=true 但 writeScope=none`);
  if (!writes && scope !== 'none') throw new Error(`BOUNDARY_VIOLATION:${id}:writes=false 但 writeScope=${scope}`);
  if (boundary === 'produce' && scope !== 'run_staging') throw new Error(`BOUNDARY_VIOLATION:${id}:produce 需要 writeScope=run_staging`);
  if (boundary === 'commit' && scope !== 'run_output') throw new Error(`BOUNDARY_VIOLATION:${id}:commit 需要 writeScope=run_output`);
  if (boundary === 'organize' && scope !== 'workspace') throw new Error(`BOUNDARY_VIOLATION:${id}:organize 需要 writeScope=workspace`);
  if (writes && !effects.includes('filesystem.write')) {
    throw new Error(`BOUNDARY_VIOLATION:${id}:写能力 effects 必须含 filesystem.write`);
  }
  if (effects.includes('filesystem.write') && !writes) {
    throw new Error(`BOUNDARY_VIOLATION:${id}:effects 含 filesystem.write 但 writes=false`);
  }
  if (effects.includes('filesystem.write') && scope === 'none') {
    throw new Error(`BOUNDARY_VIOLATION:${id}:effects 含 filesystem.write 但 writeScope=none`);
  }
  const providerType = capability.provider?.type ?? 'native';
  if (providerType === 'mcp' && (effects.includes('filesystem.write') || scope !== 'none')) {
    throw new Error(`BOUNDARY_VIOLATION:${id}:MCP 外部能力不能声明本地文件写入（外部写用 external.write）`);
  }
}
