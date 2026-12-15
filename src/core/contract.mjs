// 统一 Capability 合同（Contract）。
//
// 旧合同只有 boundary / effect / writes / reversible；新模型在保留这些执行期字段的同时，
// 统一补齐 provider / effects / writeScope / idempotency / approval / exposure / execute
// 七个维度。缺省时按 boundary + provider 推导，显式声明时校验合法取值。
//
// 旧字段（boundary 等）不是装饰：policy.mjs 在运行时真的按它检查写边界。
import { checkDeclaration, hasBoundary, isRepeatable, checkUnifiedDeclaration } from './policy.mjs';

export const PROVIDER_TYPES = new Set(['native', 'llm', 'mcp']);
export const EFFECTS = new Set([
  'pure',
  'filesystem.read',
  'filesystem.write',
  'network',
  'model.inference',
  'external.read',
  'external.write',
]);
export const WRITE_SCOPES = new Set(['none', 'run_staging', 'run_output', 'workspace']);
export const IDEMPOTENCY = new Set(['idempotent', 'non_idempotent', 'unknown']);
export const APPROVAL = new Set(['none', 'required', 'policy']);
export const EXPOSURE = new Set(['direct', 'workflow', 'internal']);

// 默认只给 Workflow 用、不进直接工具清单的能力（规范 ID）。
// 例子：text.encode / text.decode / data.json.get 是数据交接的语法，不是给模型单独点的工具。
const WORKFLOW_ONLY = new Set([
  'text.decode',
  'text.encode',
  'text.replace',
  'text.merge',
  'text.slice',
  'text.strip_fence',
  'text.split_lines',
  'text.fill_template',
  'data.json.get',
  'data.json.set',
  'data.csv.parse',
  'data.csv.build',
  'data.array.transform',
]);

export function defaultExposure(canonicalId) {
  return WORKFLOW_ONLY.has(canonicalId) ? 'workflow' : 'direct';
}

export function defaultWriteScope(boundary) {
  switch (boundary) {
    case 'produce': return 'run_staging';
    case 'commit': return 'run_output';
    case 'organize': return 'workspace';
    default: return 'none';
  }
}

export function defaultEffects({ boundary, effect, providerType }) {
  if (providerType === 'llm') {
    // LLM 能力：网络 + 模型推理，写边界由 boundary 决定（多数是 transform）
    const base = ['network', 'model.inference'];
    if (boundary === 'produce' || boundary === 'commit' || boundary === 'organize') base.push('filesystem.write');
    return base;
  }
  if (providerType === 'mcp') return ['external.read'];
  if (boundary === 'observe') {
    if (effect === 'pure') return ['pure'];
    if (effect === 'net') return ['network'];
    return ['filesystem.read'];
  }
  if (boundary === 'transform' || boundary === 'verify') {
    if (effect === 'pure' || effect === 'fs') return ['pure'];
    if (effect === 'net') return ['network'];
    return ['pure'];
  }
  if (boundary === 'produce' || boundary === 'commit') return ['filesystem.write'];
  if (boundary === 'organize') return ['filesystem.write'];
  return [effect === 'net' ? 'network' : 'pure'];
}

export function defaultIdempotency({ boundary, providerType }) {
  // 幂等性说的是「重复执行有没有外部副作用」：LLM 推理只多花一次调用，不改变外部世界，可重试。
  if (providerType === 'llm') return 'idempotent';
  if (providerType === 'mcp') return 'unknown';
  if (boundary === 'commit' || boundary === 'organize') return 'non_idempotent';
  return 'idempotent';
}

export function defaultApproval({ boundary, providerType }) {
  if (boundary === 'commit' || boundary === 'organize') return 'policy';
  if (providerType === 'mcp') return 'policy';
  return 'none';
}

function fail(id, field, value) {
  throw new Error(`CAPABILITY_CONTRACT_MISSING:${field}=${value} (${id})`);
}

function normalizeList(id, field, value, allowed) {
  if (!Array.isArray(value) || value.length === 0) fail(id, field, value);
  for (const item of value) {
    if (!allowed.has(item)) fail(id, field, item);
  }
  return [...new Set(value)];
}

/**
 * 把一条能力声明归一成统一合同。
 * 旧字段（boundary / reversible / writes / effect / run）和新字段（provider / effects / ...）都能进；
 * 缺新字段按旧字段推导；给了新字段就校验取值。
 */
export function normalizeContract(id, def, options = {}) {
  if (!def || typeof def !== 'object' || Array.isArray(def)) {
    throw new Error('CAPABILITY_CONTRACT_MISSING:def');
  }
  if (def.boundary === undefined || def.boundary === null || def.boundary === '') {
    throw new Error('CAPABILITY_CONTRACT_MISSING:boundary');
  }
  if (!hasBoundary(def.boundary)) {
    // 取值不在白名单里，等同于合同不合格（与旧注册表同一报错形状）
    throw new Error(`CAPABILITY_CONTRACT_MISSING:boundary=${def.boundary}`);
  }
  if (typeof def.reversible !== 'boolean') {
    throw new Error('CAPABILITY_CONTRACT_MISSING:reversible');
  }
  if (typeof def.writes !== 'boolean') {
    throw new Error('CAPABILITY_CONTRACT_MISSING:writes');
  }
  if (def.effect === undefined || def.effect === null || def.effect === '') {
    throw new Error('CAPABILITY_CONTRACT_MISSING:effect');
  }
  // boundary 不在白名单里 / 与 writes、effect 不自洽
  checkDeclaration(id, def.boundary, def.writes, def.effect);
  const execute = typeof def.execute === 'function' ? def.execute : def.run;
  if (typeof execute !== 'function') {
    throw new Error('CAPABILITY_CONTRACT_MISSING:run');
  }
  if (def.timeoutMs !== undefined && !(Number.isInteger(def.timeoutMs) && def.timeoutMs > 0)) {
    throw new Error(`CAPABILITY_CONTRACT_MISSING:timeoutMs=${def.timeoutMs}`);
  }

  const declaredProvider = def.provider && typeof def.provider === 'object' ? def.provider.type : def.provider;
  const providerType = options.provider ?? (declaredProvider || 'native');
  if (!PROVIDER_TYPES.has(providerType)) fail(id, 'provider', providerType);
  const provider = def.provider && typeof def.provider === 'object'
    ? { ...def.provider, type: providerType }
    : { type: providerType };

  const effects = def.effects !== undefined
    ? normalizeList(id, 'effects', def.effects, EFFECTS)
    : defaultEffects({ boundary: def.boundary, effect: def.effect, providerType });

  const writeScope = def.writeScope ?? defaultWriteScope(def.boundary);
  if (!WRITE_SCOPES.has(writeScope)) fail(id, 'writeScope', writeScope);

  const idempotency = def.idempotency ?? defaultIdempotency({ boundary: def.boundary, providerType });
  if (!IDEMPOTENCY.has(idempotency)) fail(id, 'idempotency', idempotency);

  const approval = def.approval ?? defaultApproval({ boundary: def.boundary, providerType });
  if (!APPROVAL.has(approval)) fail(id, 'approval', approval);

  const exposure = def.exposure ?? options.exposure ?? defaultExposure(id);
  if (!EXPOSURE.has(exposure)) fail(id, 'exposure', exposure);

  const record = {
    ...def,
    id,
    provider,
    effects,
    writeScope,
    idempotency,
    approval,
    exposure,
    execute,
    run: execute,
    legacyIds: Array.isArray(options.legacyIds) ? [...options.legacyIds] : [],
  };
  if (def.name === undefined) record.name = id;
  if (def.description === undefined && typeof def.summary === 'string') record.description = def.summary;
  // 统一声明约束（boundary / writes / writeScope / effects 自洽）在注册期就检查，不只在文档里写
  checkUnifiedDeclaration(record);
  return record;
}

/**
 * 对外展示的统一合同视图（去掉函数体，只留声明字段）。
 */
function providerView(provider) {
  const out = { type: provider?.type ?? 'native' };
  if (provider?.server !== undefined) out.server = provider.server;
  if (provider?.tool !== undefined) out.tool = provider.tool;
  if (provider?.transport !== undefined) out.transport = provider.transport;
  return out;
}

export function contractView(contract) {
  return {
    id: contract.id,
    legacyIds: contract.legacyIds ?? [],
    name: contract.name ?? contract.id,
    summary: contract.summary ?? '',
    description: contract.description ?? contract.summary ?? '',
    provider: providerView(contract.provider),
    effects: contract.effects ?? [],
    writeScope: contract.writeScope ?? 'none',
    idempotency: contract.idempotency ?? 'unknown',
    approval: contract.approval ?? 'none',
    exposure: contract.exposure ?? 'direct',
    boundary: contract.boundary,
    effect: contract.effect,
    writes: contract.writes,
    reversible: contract.reversible,
    timeoutMs: contract.timeoutMs ?? null,
    inputSchema: contract.inputSchema,
    outputSchema: contract.outputSchema,
  };
}
