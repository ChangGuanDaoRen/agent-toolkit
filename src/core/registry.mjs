// 中央注册表：函数（capability）与内置动作（builtin）各一张 Map，进程内单例。
// 只负责存放与查找，不负责执行——执行在 runner.mjs。
//
// 函数 = 会调模型的工人（提炼 / 成稿 / 作图 / 动画 / 验收），委员会挑它们组工序；
// 内置动作 = 执行器的语法（读写 / 编解码 / 拼模板 / 切行 / 剥壳 / 结构校验），
// 不占工人名额，不进函数清单，但工序里同样要写（否则数据交接不了）。
import { checkDeclaration, hasBoundary } from './policy.mjs';
import { expandInstances } from './instances.mjs';

const capabilities = new Map();
const builtins = new Map();
const programs = new Map();

// 「标准能力」快照：service.mjs 把内置工人与动作都注册完之后调用 markStandard()。
// 用途只有一个：判断一条程序能不能交给独立 worker 进程执行。
// 标准能力在每个进程里都有（worker 进程 import service.mjs 就有），
// 测试或临时进程注册的能力只活在当前进程，交给 worker 会 UNKNOWN_CAPABILITY。
let standardDefs = null;

export function markStandard() {
  standardDefs = new Map();
  for (const [id, def] of capabilities) standardDefs.set(id, def);
  for (const [id, def] of builtins) standardDefs.set(id, def);
  return standardDefs.size;
}

/** 这个能力是不是标准能力（按对象身份认脸：同 id 被测试覆盖过也算非标准）。 */
export function isStandardCapability(id) {
  if (!standardDefs) return false;
  let def = null;
  try {
    def = getExecutable(id);
  } catch {
    return false;
  }
  return standardDefs.get(id) === def;
}

// boundary 只有五种合法取值：
//   observe 观察 / transform 纯变换 / produce 产出（可写暂存区）/ verify 校验 / commit 落盘（可写输出区）
// effect 只有三种：pure 纯计算 / fs 文件 / net 网络。白名单在 policy.mjs，这里只引用。

/**
 * 注册一个能力。def 必须带 boundary、reversible、writes、effect，缺一样就抛合同错误；
 * boundary 与 writes / effect 对不上就抛 BOUNDARY_VIOLATION。
 * 返回真正入库的那条记录（避免调用方后续改动污染注册表）。
 */
export function registerCapability(id, def) {
  const record = checkAndCopy(id, def);
  capabilities.set(id, record);
  return record;
}

/**
 * 注册一个内置动作。校验规则与能力相同（它们同样要落盘、要守边界），
 * 区别只在身份：内置动作不进「工人表」，list 里单独列在 builtins 下。
 */
export function registerBuiltin(id, def) {
  const record = checkAndCopy(id, def);
  builtins.set(id, record);
  return record;
}

function checkAndCopy(id, def) {
  if (!def || typeof def !== 'object' || Array.isArray(def)) {
    throw new Error('CAPABILITY_CONTRACT_MISSING:def');
  }
  if (def.boundary === undefined || def.boundary === null || def.boundary === '') {
    throw new Error('CAPABILITY_CONTRACT_MISSING:boundary');
  }
  if (!hasBoundary(def.boundary)) {
    // 取值不在白名单里，等同于合同不合格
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
  if (typeof def.run !== 'function') {
    throw new Error('CAPABILITY_CONTRACT_MISSING:run');
  }
  // 声明与 boundary 规则必须自洽，否则不许入库
  checkDeclaration(id, def.boundary, def.writes, def.effect);
  if (def.timeoutMs !== undefined && !(Number.isInteger(def.timeoutMs) && def.timeoutMs > 0)) {
    throw new Error(`CAPABILITY_CONTRACT_MISSING:timeoutMs=${def.timeoutMs}`);
  }
  return { ...def, id };
}

/**
 * 校验并归一化一条程序：steps 非空、id 唯一、capability 已注册、input 是对象。
 * 文件程序与运行时提交的内联程序走同一套规则，避免两套入口两套坑。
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
      // 委员最常犯的错是把字段写成 action；直接把正确形状说出来，别让它去翻历史 run
      const hint = step.action !== undefined
        ? '你写的是 action。每步的字段名是 capability，例如 {"id":"read","capability":"read-file","input":{...}}'
        : '每步必须有 capability（函数或内置动作的 id，先用 list 查）';
      throw new Error(`PROGRAM_INVALID:${at}.capability: ${hint}`);
    }
    // 未知能力在提交/加载时就拒绝，不要等到跑起来才发现（函数和内置动作都允许）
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
    // （目标被覆盖、源可能已经没了），两者都直接禁止。
    if (step.map !== undefined) {
      const executable = getExecutable(step.capability);
      if (executable.boundary === 'commit' || executable.boundary === 'organize') {
        throw new Error(`PROGRAM_INVALID:${at}.map：${step.capability} 是 ${executable.boundary}，不可重复执行，不能用 map`);
      }
    }
    // concurrency 必须一起带下去：以前校验完就丢，runner 读 stepDef.concurrency 永远是 undefined，
    // 步骤级并发设置静默退回默认 4。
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

/**
 * 注册一个程序。program 至少要有 steps 数组，形如
 * { steps: [{ id, capability, input }] }。
 */
export function registerProgram(id, manifest, program, instances = {}) {
  const record = normalizeProgram(id, manifest, program, instances);
  programs.set(id, record);
  return record;
}

export function getCapability(id) {
  const found = capabilities.get(id);
  if (!found) throw new Error(`UNKNOWN_CAPABILITY:${id}`);
  return found;
}

export function getBuiltin(id) {
  const found = builtins.get(id);
  if (!found) throw new Error(`UNKNOWN_BUILTIN:${id}`);
  return found;
}

// 执行器用这个：函数优先，内置动作兜底。
export function getExecutable(id) {
  const found = capabilities.get(id) ?? builtins.get(id);
  if (!found) throw new Error(`UNKNOWN_CAPABILITY:${id}`);
  return found;
}

export function isFunction(id) {
  return capabilities.has(id);
}

export function getProgram(id) {
  const found = programs.get(id);
  if (!found) throw new Error(`UNKNOWN_PROGRAM:${id}`);
  return found;
}

export function listCapabilities() {
  return [...capabilities.keys()];
}

export function listBuiltins() {
  return [...builtins.keys()];
}

export function listPrograms() {
  return [...programs.keys()];
}

/**
 * 清空工序表，只清工序，不动能力表。
 * 面板一个进程要看多个车间，而 registry 是按 id 全局唯一的一张表；每处理一个车间就
 * 重新按「全局库 + 该车间 programs/」装载一次，才不会把 A 车间的同名工序当成 B 的。
 */
export function clearPrograms() {
  programs.clear();
}
