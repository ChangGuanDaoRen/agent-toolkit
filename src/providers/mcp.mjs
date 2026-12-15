// MCP Provider：把外部 MCP Server 提供的工具适配成统一 Capability。
// 只做适配与调用，不复制任何外部服务的业务实现（Browser / GitHub / Gmail 都在各自 Server 里）。
//
// 安全模型（2026-12-15 第二轮）：
//   - 远程 Annotation（readOnlyHint / destructiveHint / idempotentHint）只是提示，不能授予本地信任。
//     信任级别、approval、idempotency、exposure 全部来自本地 mcp-servers.json 的 tools 策略；
//     未配置的工具默认 trust=unknown / idempotency=unknown / approval=required（fail closed）。
//   - Capability Contract 里不保存 Manager / Client / Transport 等运行时对象，只留可序列化的
//     { type:'mcp', server, tool, transport }；实际连接由运行时（或 Worker 自己）按配置重建。
//   - 传输层不确定失败（超时/断连）且幂等性不是 idempotent 时，报 OUTCOME_UNKNOWN，不自动重试。
let defaultManager = null;

/** 服务进程默认的 MCP Client Manager（agent-toolkit 内只有一份连接管理） */
export function setMcpManager(manager) {
  defaultManager = manager;
}

export function getMcpManager() {
  return defaultManager;
}

const TRUST_LEVELS = new Set(['read_only', 'external_write', 'unknown']);
const APPROVAL_MODES = new Set(['none', 'required', 'policy']);
const IDEMPOTENCY_MODES = new Set(['idempotent', 'non_idempotent', 'unknown']);
const EXPOSURE_MODES = new Set(['direct', 'workflow', 'internal']);

/**
 * 解析单个远程工具的本地策略。
 * 输入：server 配置（含可选 tools 策略表）+ 工具名 + 远程 annotations（只作为风险提示）。
 * 输出：统一策略（enabled / trust / approval / idempotency / exposure / effects / boundary / policySource）。
 */
export function resolveToolPolicy(serverConfig = {}, toolName, annotations = {}) {
  const tools = serverConfig.tools && typeof serverConfig.tools === 'object' && !Array.isArray(serverConfig.tools)
    ? serverConfig.tools
    : null;
  const listed = tools !== null && Object.hasOwn(tools, toolName);
  const local = listed && tools[toolName] && typeof tools[toolName] === 'object' ? tools[toolName] : {};

  // 启用规则：显式 enabled:false 永远禁用；给了 tools 白名单时，未列出的工具默认禁用
  // （allowUnlistedTools:true 可放开）；没有 tools 表时默认启用（兼容旧配置）。
  let enabled = true;
  if (local.enabled === false) enabled = false;
  else if (tools !== null && !listed) enabled = serverConfig.allowUnlistedTools === true;

  // trust：只有本地配置能给 read_only / external_write；远程 readOnlyHint 不能提升信任。
  const trust = TRUST_LEVELS.has(local.trust) ? local.trust : 'unknown';

  // approval：本地配置优先；未配置时 read_only → none，其它 → required（fail closed）。
  let approval = APPROVAL_MODES.has(local.approval) ? local.approval : (trust === 'read_only' ? 'none' : 'required');
  // 远程 Annotation 只能提高风险级别：destructiveHint 把 none 提升为 required。
  if (annotations.destructiveHint === true && approval === 'none') approval = 'required';

  // idempotency：只有本地信任策略能给出 idempotent；Annotation 不能把默认 unknown 升成 idempotent。
  let idempotency = IDEMPOTENCY_MODES.has(local.idempotency)
    ? local.idempotency
    : (trust === 'read_only' ? 'idempotent' : 'unknown');
  if (!IDEMPOTENCY_MODES.has(local.idempotency) && annotations.idempotentHint === false) idempotency = 'unknown';

  const exposure = EXPOSURE_MODES.has(local.exposure) ? local.exposure : 'direct';
  const effects = trust === 'read_only' ? ['network', 'external.read'] : ['network', 'external.write'];
  const boundary = trust === 'read_only' ? 'observe' : 'transform';
  const policySource = (listed && Object.keys(local).length > 0) ? 'local_config' : 'default_policy';

  return {
    enabled,
    trust,
    approval,
    idempotency,
    exposure,
    effects,
    boundary,
    writes: false,
    reversible: trust === 'read_only',
    policySource,
    remoteAnnotations: {
      readOnlyHint: annotations.readOnlyHint === true,
      destructiveHint: annotations.destructiveHint === true,
      idempotentHint: annotations.idempotentHint === true,
    },
  };
}

function transportError(error) {
  const err = new Error(String(error?.message ?? error));
  err.code = error?.code;
  err.transport = true;
  return err;
}

/** 传输层「不确定」失败：请求可能已发出但没拿到结果（超时、断连、连接关闭）。 */
export function isUncertainTransportError(error) {
  if (!error) return false;
  if (error.isToolError === true) return false;
  if (error.transport === true) return true;
  const msg = String(error?.message ?? error);
  if (error?.name === 'McpError' && /timeout|closed|connection|aborted/i.test(msg)) return true;
  if (/timed out|timeout|ECONNRESET|ECONNREFUSED|EPIPE|socket|connection closed|fetch failed|aborted/i.test(msg)) return true;
  return false;
}

export async function invokeMcp(capability, input, ctx = {}) {
  const provider = capability.provider ?? {};
  const manager = ctx.mcpManager ?? defaultManager;
  if (!manager) {
    const err = new Error(`MCP_CLIENT_UNAVAILABLE:${provider.server ?? 'unknown'}`);
    err.code = 'MCP_CLIENT_UNAVAILABLE';
    err.retryable = false;
    throw err;
  }
  const timeoutMs = ctx?.timeoutMs ?? capability.timeoutMs;
  const idem = capability.idempotency ?? 'unknown';
  let attempts = 0;

  for (;;) {
    attempts += 1;
    let result;
    try {
      result = await manager.callTool(provider.server, provider.tool, input ?? {}, {
        signal: ctx?.signal,
        timeoutMs,
      });
    } catch (error) {
      if (error?.name === 'AbortError' || ctx?.signal?.aborted) throw error;
      const code = error?.code;
      if (code === 'MCP_SERVER_DISABLED' || code === 'MCP_SERVER_UNKNOWN' || code === 'MCP_CLIENT_CLOSED' || code === 'MCP_CLIENT_UNAVAILABLE') {
        throw error;
      }
      if (isUncertainTransportError(error)) {
        // 幂等操作：重连后最多再试一次；非幂等/unknown：报 OUTCOME_UNKNOWN，绝不盲目重发。
        if (idem === 'idempotent' && attempts < 2) {
          continue;
        }
        const err = new Error(`OUTCOME_UNKNOWN:${provider.server}.${provider.tool}:${String(error?.message ?? error)}`);
        err.code = 'OUTCOME_UNKNOWN';
        err.outcome = 'unknown';
        err.retryable = false;
        throw err;
      }
      throw error;
    }
    if (result?.isError === true) {
      const text = Array.isArray(result.content)
        ? result.content.map((item) => (item?.type === 'text' ? item.text : '')).join('\n').trim()
        : '';
      const err = new Error(`MCP_TOOL_ERROR:${provider.server}.${provider.tool}${text ? `:${text.slice(0, 300)}` : ''}`);
      err.code = 'MCP_TOOL_ERROR';
      err.retryable = false;
      err.isToolError = true;
      throw err;
    }
    return result;
  }
}

/** 把本地 validate.mjs 支持的关键字裁出来（远程 schema 的 anyOf/$ref 之类不参与本地校验）。 */
function sanitizeSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { type: 'object' };
  const out = {};
  const types = ['object', 'string', 'number', 'integer', 'boolean', 'array', 'null'];
  if (typeof schema.type === 'string' && types.includes(schema.type)) out.type = schema.type;
  else if (Array.isArray(schema.type)) {
    const kept = schema.type.filter((t) => types.includes(t));
    if (kept.length) out.type = kept;
  }
  if (Array.isArray(schema.required)) out.required = [...schema.required];
  if (Array.isArray(schema.enum)) out.enum = [...schema.enum];
  if (typeof schema.minimum === 'number') out.minimum = schema.minimum;
  if (typeof schema.maximum === 'number') out.maximum = schema.maximum;
  if (typeof schema.minItems === 'number') out.minItems = schema.minItems;
  if (typeof schema.maxItems === 'number') out.maxItems = schema.maxItems;
  if (schema.additionalProperties === false) out.additionalProperties = false;
  if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
    out.properties = {};
    for (const [key, sub] of Object.entries(schema.properties)) out.properties[key] = sanitizeSchema(sub);
  }
  if (schema.items && typeof schema.items === 'object') out.items = sanitizeSchema(schema.items);
  if (!out.type) out.type = 'object';
  return out;
}

export function mcpCapabilityId(serverId, toolName) {
  return `mcp.${serverId}.${toolName}`;
}

/**
 * 把一个 MCP 工具 + 本地策略转成统一 Capability 声明。
 * 注意：provider 里只有可序列化的声明字段，没有 manager / client / transport 实例。
 */
export function buildMcpCapability({ serverId, tool, serverConfig = {}, transport = 'stdio', timeoutMs = 60_000 }) {
  const annotations = tool.annotations && typeof tool.annotations === 'object' ? tool.annotations : {};
  const policy = resolveToolPolicy(serverConfig, tool.name, annotations);
  const id = mcpCapabilityId(serverId, tool.name);
  const provider = { type: 'mcp', server: serverId, tool: tool.name, transport };
  return {
    id,
    name: tool.name,
    summary: typeof tool.description === 'string' && tool.description.trim() !== ''
      ? tool.description.trim().slice(0, 200)
      : `MCP ${serverId}/${tool.name}`,
    description: typeof tool.description === 'string' ? tool.description : '',
    boundary: policy.boundary,
    effect: 'net',
    writes: false,
    reversible: policy.reversible,
    provider,
    effects: policy.effects,
    writeScope: 'none',
    idempotency: policy.idempotency,
    approval: policy.approval,
    exposure: policy.exposure,
    trust: policy.trust,
    policySource: policy.policySource,
    remoteAnnotations: policy.remoteAnnotations,
    timeoutMs,
    inputSchema: sanitizeSchema(tool.inputSchema),
    outputSchema: {
      type: 'object',
      properties: {
        content: { type: 'array' },
        structuredContent: { type: 'object' },
        isError: { type: 'boolean' },
      },
    },
    execute: async (input, ctx = {}) => invokeMcp(
      { id, provider, timeoutMs, idempotency: policy.idempotency },
      input,
      ctx,
    ),
  };
}

export { transportError };
