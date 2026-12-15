// MCP Provider：把外部 MCP Server 提供的工具适配成统一 Capability。
// 只做适配与调用，不复制任何外部服务的业务实现（Browser / GitHub / Gmail 都在各自 Server 里）。
import crypto from 'node:crypto';

let defaultManager = null;

/** 服务进程默认的 MCP Client Manager（agent-toolkit 内只有一份连接管理） */
export function setMcpManager(manager) {
  defaultManager = manager;
}

export function getMcpManager() {
  return defaultManager;
}

export async function invokeMcp(capability, input, ctx = {}) {
  const provider = capability.provider ?? {};
  const manager = provider.manager ?? defaultManager;
  if (!manager) {
    const err = new Error(`MCP_CLIENT_UNAVAILABLE:${provider.server ?? 'unknown'}`);
    err.retryable = false;
    throw err;
  }
  // 取消语义：本地 AbortSignal 只中断这一次等待，不代表远程副作用被撤销。
  const result = await manager.callTool(provider.server, provider.tool, input ?? {}, {
    signal: ctx?.signal,
    timeoutMs: ctx?.timeoutMs ?? capability.timeoutMs,
  });
  if (result?.isError === true) {
    const text = Array.isArray(result.content)
      ? result.content.map((item) => (item?.type === 'text' ? item.text : '')).join('\n').trim()
      : '';
    const err = new Error(`MCP_TOOL_ERROR:${provider.server}.${provider.tool}${text ? `:${text.slice(0, 300)}` : ''}`);
    err.retryable = false;
    throw err;
  }
  return result;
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
  if (!out.type && (out.properties || out.properties === undefined)) out.type = 'object';
  return out;
}

export function mcpCapabilityId(serverId, toolName) {
  return `mcp.${serverId}.${toolName}`;
}

/**
 * 把一个 MCP 工具描述转成统一 Capability 声明。
 * 安全口径：MCP 注解（readOnlyHint / destructiveHint / idempotentHint）只是提示，不是权限系统。
 *   - 只读且可幂等 → observe / idempotent / approval none
 *   - 写入或未知  → transform（本地不写文件，外部写）/ unknown / approval policy
 * enabled=false 的 Server 不注册（由 manager 过滤）。
 */
export function buildMcpCapability({ serverId, tool, manager, transport = 'stdio', timeoutMs = 60_000 }) {
  const annotations = tool.annotations && typeof tool.annotations === 'object' ? tool.annotations : {};
  const readOnly = annotations.readOnlyHint === true;
  const destructive = annotations.destructiveHint === true;
  const idempotency = readOnly
    ? (annotations.idempotentHint === false ? 'unknown' : 'idempotent')
    : 'unknown';
  const approval = readOnly ? 'none' : (destructive ? 'required' : 'policy');
  const id = mcpCapabilityId(serverId, tool.name);
  return {
    id,
    name: tool.name,
    summary: typeof tool.description === 'string' && tool.description.trim() !== ''
      ? tool.description.trim().slice(0, 200)
      : `MCP ${serverId}/${tool.name}`,
    description: typeof tool.description === 'string' ? tool.description : '',
    boundary: readOnly ? 'observe' : 'transform',
    effect: 'net',
    writes: false,
    reversible: readOnly,
    provider: { type: 'mcp', server: serverId, tool: tool.name, transport, manager },
    effects: readOnly ? ['network', 'external.read'] : ['network', 'external.write'],
    writeScope: 'none',
    idempotency,
    approval,
    exposure: 'direct',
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
    annotations,
    callId: () => `mcp-${crypto.randomBytes(3).toString('hex')}`,
    execute: async (input, ctx = {}) => invokeMcp(
      {
        id,
        provider: { type: 'mcp', server: serverId, tool: tool.name, manager },
        timeoutMs,
      },
      input,
      ctx,
    ),
  };
}
