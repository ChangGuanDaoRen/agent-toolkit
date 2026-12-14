// boundary 规则表：boundary 不是标签，是执行期真的会挡人的规矩。
// 规则两件事：这种东西准不准写、准写的话只能写进哪个目录（ctx 里对应键）。
// effect 是另一件事：这一步碰什么（纯计算 / 文件 / 网络），决定重试要不要花钱、要不要计量。
// 能力声明必须自报 writes:boolean 与 effect，跟规则不一致就 BOUNDARY_VIOLATION / CONTRACT_MISSING。

const RULES = {
  observe: { canWrite: false },
  transform: { canWrite: false },
  produce: { canWrite: true, onlyInside: 'stagingDir' },
  verify: { canWrite: false },
  // 交付：默认落成品区；给了车间内路径时落车间（两者都算「交出去」，但都必须有明确根）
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
