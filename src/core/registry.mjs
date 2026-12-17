// Capability Registry（单一注册表）。
//
// 重构前：函数（capability）与内置动作（builtin）是两张 Map，靠「是否调模型」分身份。
// 重构后：只有一张 capabilities Map。所有可执行能力（native / llm / mcp）同表、同合同、同调用入口。
//   - 规范 ID：领域化命名（filesystem.read_file / text.decode / generation.draft / mcp.<server>.<tool>）
//   - 旧 ID：CAPABILITY_ALIASES 里的别名永久可查（旧 Workflow JSON 不用改）
//   - registerBuiltin 只作为旧调用方的兼容别名保留，不再改变身份分类
import { normalizeContract } from './contract.mjs';
import { expandInstances } from './instances.mjs';

// 旧 ID → 规范 ID（唯一映射源）
export const CAPABILITY_ALIASES = Object.freeze({
  'read-file': 'filesystem.read_file',
  'write-file': 'filesystem.write_file',
  'list-dir': 'filesystem.list_directory',
  'append-file': 'filesystem.append_file',
  'move-path': 'filesystem.move_path',
  'delete-path': 'filesystem.delete_path',
  'restore-path': 'filesystem.restore_path',
  'promote-file': 'filesystem.promote_file',
  'process-run': 'process.run',
  'decode-text': 'text.decode',
  'encode-text': 'text.encode',
  'replace-text': 'text.replace',
  'merge-text': 'text.merge',
  'slice-text': 'text.slice',
  'diff-text': 'text.diff',
  'strip-fence': 'text.strip_fence',
  'split-lines': 'text.split_lines',
  'fill-template': 'text.fill_template',
  'json-get': 'data.json.get',
  'json-set': 'data.json.set',
  'csv-parse': 'data.csv.parse',
  'csv-build': 'data.csv.build',
  'array-transform': 'data.array.transform',
  'verify-data': 'data.verify',
  'verify-number': 'data.verify_number',
  'extract-document': 'document.extract',
  extract: 'generation.extract',
  draft: 'generation.draft',
  draw: 'generation.draw',
  animate: 'generation.animate',
  judge: 'generation.judge',
});

const ALIAS_TO_CANONICAL = new Map(Object.entries(CAPABILITY_ALIASES));
const CANONICAL_TO_LEGACY = new Map();
for (const [legacy, canonical] of ALIAS_TO_CANONICAL) {
  if (!CANONICAL_TO_LEGACY.has(canonical)) CANONICAL_TO_LEGACY.set(canonical, []);
  CANONICAL_TO_LEGACY.get(canonical).push(legacy);
}

const capabilities = new Map(); // canonical id -> record
const programs = new Map();

// 「标准能力」快照：service.mjs 把内置能力注册完之后调用 markStandard()。
// 独立 worker 进程启动后拥有同样的标准能力；测试/临时进程注册的额外能力不在快照里。
let standardDefs = null;

export function canonicalCapabilityId(id) {
  return ALIAS_TO_CANONICAL.get(id) ?? id;
}

export function legacyIdsOf(canonicalId) {
  return [...(CANONICAL_TO_LEGACY.get(canonicalId) ?? [])];
}

export function markStandard() {
  standardDefs = new Map(capabilities);
  return standardDefs.size;
}

export function isStandardCapability(id) {
  if (!standardDefs) return false;
  let def = null;
  try {
    def = getExecutable(id);
  } catch {
    return false;
  }
  return standardDefs.get(def.id) === def;
}

/**
 * 注册一个 Capability（native / llm / mcp 同表）。
 * options.provider：'native' | 'llm' | 'mcp'（缺省读 def.provider.type，再缺省 native）
 * options.exposure / effects / writeScope / idempotency / approval 可覆盖推导（写进合同）
 */
export function registerCapability(id, def, options = {}) {
  const canonical = canonicalCapabilityId(id);
  const record = normalizeContract(canonical, def, {
    ...options,
    legacyIds: legacyIdsOf(canonical),
  });
  capabilities.set(canonical, record);
  return record;
}

/** 兼容别名：旧代码调 registerBuiltin 注册本地能力，落到同一张表。 */
export function registerBuiltin(id, def) {
  return registerCapability(id, def, { provider: 'native' });
}

/** 注销能力（MCP Server 禁用/断开时撤掉远程工具）。 */
export function unregisterCapability(id) {
  const canonical = canonicalCapabilityId(id);
  return capabilities.delete(canonical);
}

export function hasCapability(id) {
  return capabilities.has(canonicalCapabilityId(id));
}

export function getCapability(id) {
  const found = capabilities.get(canonicalCapabilityId(id));
  if (!found) throw new Error(`UNKNOWN_CAPABILITY:${id}`);
  return found;
}

/** 兼容别名：旧代码按 builtin 查，也走同一张表。 */
export function getBuiltin(id) {
  const found = capabilities.get(canonicalCapabilityId(id));
  if (!found) throw new Error(`UNKNOWN_BUILTIN:${id}`);
  return found;
}

export function getExecutable(id) {
  const found = capabilities.get(canonicalCapabilityId(id));
  if (!found) throw new Error(`UNKNOWN_CAPABILITY:${id}`);
  return found;
}

export function isFunction(id) {
  const found = capabilities.get(canonicalCapabilityId(id));
  return found?.provider?.type === 'llm';
}

export function listCapabilities() {
  return [...capabilities.keys()];
}

export function listCanonicalCapabilities() {
  return [...capabilities.keys()];
}

/** 旧 ID 列表（兼容视图）：每个规范 ID 的旧别名。 */
export function listLegacyCapabilities() {
  return [...capabilities.keys()].flatMap((id) => legacyIdsOf(id));
}

export function listByProvider(type) {
  return [...capabilities.entries()].filter(([, def]) => def.provider?.type === type).map(([id]) => id);
}

/** 兼容视图：旧「内置动作」= native provider 的能力（返回旧 ID）。 */
export function listBuiltins() {
  return listByProvider('native').map((id) => legacyIdsOf(id)[0] ?? id);
}

/** 兼容视图：旧「函数」= llm provider 的能力（返回旧 ID）。 */
export function listLlmCapabilities() {
  return listByProvider('llm').map((id) => legacyIdsOf(id)[0] ?? id);
}

export function listPrograms() {
  return [...programs.keys()];
}

export function clearPrograms() {
  programs.clear();
}

/**
 * 校验并归一化一条 Workflow：steps 非空、id 唯一、capability 可解析（新旧 ID 都认）、input 是对象。
 * instances：步骤里写 use 时按它展开（不传就当空表，写了 use 会报 INSTANCE_NOT_FOUND）。
 */
export function normalizeProgram(id, manifest, program, instances = {}) {
  if (typeof id !== 'string' || id === '') throw new Error('PROGRAM_INVALID:id');
  if (!program || typeof program !== 'object' || Array.isArray(program)) {
    throw new Error(`PROGRAM_INVALID:${id}`);
  }
  if (!Array.isArray(program.steps) || program.steps.length === 0) {
    throw new Error(`PROGRAM_INVALID:${id}:steps 必须是非空数组`);
  }

  const seen = new Set();
  const steps = expandInstances(program.steps, instances).map((step, index) => {
    const at = `${id}:steps[${index}]`;
    if (!step || typeof step !== 'object' || Array.isArray(step)) throw new Error(`PROGRAM_INVALID:${at}`);
    if (typeof step.id !== 'string' || step.id === '') throw new Error(`PROGRAM_INVALID:${at}.id`);
    // 步骤 id 会进日志文件名，不能带路径分隔符、盘符或 ..
    if (!/^[A-Za-z0-9._\u4e00-\u9fa5-]{1,64}$/.test(step.id) || step.id === '.' || step.id === '..' || step.id.includes('..')) {
      throw new Error(`PROGRAM_INVALID:${at}.id：只能用字母、数字、下划线、中划线、点、汉字，1–64 字，且不能含 ..`);
    }
    if (seen.has(step.id)) throw new Error(`PROGRAM_INVALID:${at}:步骤 id 重复 ${step.id}`);
    seen.add(step.id);
    if (typeof step.capability !== 'string' || step.capability === '') {
      const hint = step.action !== undefined
        ? '你写的是 action。每步的字段名是 capability，例如 {"id":"read","capability":"filesystem.read_file","input":{...}}'
        : '每步必须有 capability（先用 capability_list 查可用的 id）';
      throw new Error(`PROGRAM_INVALID:${at}.capability: ${hint}`);
    }
    // 未知能力在提交/加载时就拒绝（旧 ID 通过别名解析）
    try {
      getExecutable(step.capability);
    } catch {
      throw new Error(`UNKNOWN_CAPABILITY:${step.capability}（${at}；先 list 看可用的 id）`);
    }
    if (step.concurrency !== undefined) {
      const value = step.concurrency;
      if (!Number.isInteger(value) || value < 1 || value > 32) {
        throw new Error(`PROGRAM_INVALID:${at}.concurrency：可选，整数 1–32（map 的并发度，默认取运行配置或 4）`);
      }
    }
    if (step.input !== undefined && (typeof step.input !== 'object' || step.input === null || Array.isArray(step.input))) {
      throw new Error(`PROGRAM_INVALID:${at}.input`);
    }
    // map 会对每个元素重复执行同一步骤：commit 重复就是覆盖成品，organize 重复就是再搬一次
    if (step.map !== undefined) {
      const executable = getExecutable(step.capability);
      if (executable.boundary === 'commit' || executable.boundary === 'organize') {
        throw new Error(`PROGRAM_INVALID:${at}.map：${step.capability} 是 ${executable.boundary}，不可重复执行，不能用 map`);
      }
    }
    return {
      id: step.id,
      capability: step.capability,
      input: step.input ?? {},
      ...(step.map !== undefined ? { map: step.map } : {}),
      ...(step.concurrency !== undefined ? { concurrency: step.concurrency } : {}),
    };
  });

  return { id, manifest: manifest ?? {}, steps };
}

export function registerProgram(id, manifest, program, instances = {}) {
  const record = normalizeProgram(id, manifest, program, instances);
  programs.set(id, record);
  return record;
}

export function getProgram(id) {
  const found = programs.get(id);
  if (!found) throw new Error(`UNKNOWN_PROGRAM:${id}`);
  return found;
}
