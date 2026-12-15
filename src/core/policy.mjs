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

// ---------------- 统一 Capability 策略（2026-12-15 重构） ----------------

/**
 * 重试判定：看 idempotency（外部副作用是否安全重复），而不是只看异常。
 *   idempotent       → 可重试（LLM 推理只多花一次调用，无外部副作用）
 *   non_idempotent   → 不自动重试（commit / organize / 外部写）
 *   unknown          → 不自动重试（MCP 未声明只读；先查询结果，不盲目重发）
 */
export function isRetryableCapability(capability) {
  if (!capability) return false;
  const idem = capability.idempotency;
  if (idem === 'idempotent') return true;
  if (idem === 'non_idempotent' || idem === 'unknown') return false;
  return isRepeatable(capability.boundary);
}

/**
 * approval 策略检查。只在「受控直接调用」时开启（ctx.enforceApproval === true）：
 * Workflow 内部已由 boundary/checkContext 约束，MCP/CLI 直调能力才是需要人工确认的入口。
 * approval=none 放行；required 需要 ctx.approved===true；
 * policy 需要 ctx.approved===true，或 ctx.approvalPolicy(capability, ctx) 返回 {ok:true}。
 */
export function checkApproval(capability, ctx = {}) {
  if (!ctx.enforceApproval) return;
  const mode = capability.approval ?? 'none';
  if (mode === 'none') return;
  if (ctx.approved === true) return;
  if (mode === 'policy' && typeof ctx.approvalPolicy === 'function') {
    const verdict = ctx.approvalPolicy(capability, ctx);
    if (verdict === true || verdict?.ok === true) return;
    const err = new Error(`APPROVAL_DENIED:${capability.id}`);
    err.code = 'APPROVAL_DENIED';
    err.retryable = false;
    throw err;
  }
  const err = new Error(`APPROVAL_REQUIRED:${capability.id}（approval=${mode}）`);
  err.code = 'APPROVAL_REQUIRED';
  err.retryable = false;
  throw err;
}

/** exposure 检查：internal 永不外露；受控入口（requireDirect）只放 direct。 */
export function checkExposure(capability, ctx = {}) {
  const exposure = capability.exposure ?? 'direct';
  if (exposure === 'internal' && ctx.internal !== true) {
    const err = new Error(`CAPABILITY_NOT_EXPOSED:${capability.id}:internal`);
    err.code = 'CAPABILITY_NOT_EXPOSED';
    err.retryable = false;
    throw err;
  }
  if (ctx.requireDirect === true && exposure !== 'direct') {
    const err = new Error(`CAPABILITY_NOT_EXPOSED:${capability.id}:${exposure}`);
    err.code = 'CAPABILITY_NOT_EXPOSED';
    err.retryable = false;
    throw err;
  }
}

/** 统一声明校验：effects / writeScope / boundary 三者必须自洽。 */
export function checkUnifiedDeclaration(capability) {
  if (capability.writeScope === 'none' && capability.writes === true) {
    throw new Error(`BOUNDARY_VIOLATION:${capability.id}:writes=true 但 writeScope=none`);
  }
  if (capability.boundary === 'commit' && capability.writeScope !== 'run_output') {
    throw new Error(`BOUNDARY_VIOLATION:${capability.id}:commit 需要 writeScope=run_output`);
  }
  if (capability.boundary === 'organize' && capability.writeScope !== 'workspace') {
    throw new Error(`BOUNDARY_VIOLATION:${capability.id}:organize 需要 writeScope=workspace`);
  }
}
