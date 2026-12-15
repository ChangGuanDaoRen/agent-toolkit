// 按目标路径的写锁：进程内串行 + 跨进程文件锁 + Windows 瞬时错误有界重试。
//
// 支持范围（先写清楚，别把它当成分布式锁）：
//   - 保证：**同一台机器**上，本工程自己启动的多个进程之间互斥；
//   - 不保证：别的程序（编辑器、git）会遵守这把锁——它是协作式的；
//   - 不保证：跨机器（网络盘）的互斥。锁里记了 hostname，但无法验证别的主机上的 pid 是否还活着，
//     所以遇到别的主机的锁一律不抢，只如实超时报错，请人工确认后删除。
//
// 协议（这一版把竞态彻底串起来）：
//   1. 所有「创建 / 删除 / 回收」动作都必须在**门闩**（`<lock>.gate`）里做，门闩用 wx 排他创建。
//      这样同一时刻只有一个进程在改动这把锁，不会出现「A 回收旧锁、B 还在按旧判断回收，
//      结果把 A 刚建的新锁也移走」的 ABA 问题。
//   2. 锁内容先写进临时文件，再用 link() 原子地「仅当不存在时」挂到锁文件名上。
//      好处：锁文件一旦出现就已经带完整元数据，不存在「建了文件但还没写内容」的空锁窗口。
//   3. 过期判断只看**持有者 pid 是否存活**（同机）。不再用「时间超过多少就算过期」——
//      合法的长任务不能因为跑得久就被别人抢锁。别的主机的锁不判过期，只能人工处理。
//   4. 释放必须核对 token；读不出元数据或 token 不匹配时一律不删（宁可留一个可疑文件，
//      也不误删别人的锁）。这种情况会打一条 warn，路径与持有者信息都在里面。
//   5. 元数据写入失败时，只删「自己刚创建的那个 inode」：靠 open 句柄的 fstat 与路径 stat
//      比对 inode 号，别的一概不碰。
//
// 已知边界（如实写）：
//   - 进程被 SIGKILL 会留下锁文件；同机靠「pid 已死」恢复，跨机只能人工删。
//   - pid 复用（旧 pid 被新进程占用）会让死锁看起来像活的；概率低，代价是「等不到锁」而不是「数据被覆盖」。
import { getEnv } from './env.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const chains = new Map(); // key -> { tail, count }
const HOST = os.hostname();
const LOCK_VERSION = 2;

/** 对同一个 key 串行执行 action；返回 action 的 promise。 */
export function withFileLock(key, action) {
  const entry = chains.get(key) ?? { tail: Promise.resolve(), count: 0 };
  entry.count += 1;
  chains.set(key, entry);
  const next = entry.tail.then(action, action);
  entry.tail = next.catch(() => {});
  const cleanup = () => {
    entry.count -= 1;
    // 队列空了就把这一项删掉：长期运行的面板里不能攒一屋子已经没人等的键
    if (entry.count === 0 && chains.get(key) === entry) chains.delete(key);
  };
  next.then(cleanup, cleanup);
  return next;
}

/** 当前有多少条路径在排队（测试用） */
export function lockSize() {
  return chains.size;
}

const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);

/**
 * 重命名，遇到 Windows 瞬时占用错误时短暂重试。
 * 只重试有限次，最后仍失败就原样抛出（不伪装成功）。
 */
export async function renameWithRetry(from, to, { attempts = 6, baseDelayMs = 12 } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!TRANSIENT.has(error?.code)) throw error;
      if (attempt === attempts) break;
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * attempt));
    }
  }
  throw lastError;
}

/* ---------------- 跨进程锁 ---------------- */

/** 锁文件放在目标同目录：那是唯一「两条 run 都一定看得见」的位置。 */
export function lockPathFor(target) {
  return path.join(path.dirname(target), `.${path.basename(target)}.lock`);
}

function gatePathFor(lockFile) {
  return `${lockFile}.gate`;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 说明进程在，只是没权限发信号
    return error?.code === 'EPERM';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function backoff(attempt) {
  // 15ms 起，封顶 120ms；加抖动，避免多个等待者同步醒来一起抢门闩
  const base = Math.min(120, 15 * 1.6 ** attempt);
  return Math.max(1, Math.round(base * (0.7 + Math.random() * 0.6)));
}

/** 读锁文件：返回 { meta|null, stat }；文件不存在返回 null。读失败抛 LOCK_UNREADABLE 的原料。 */
async function snapshotLock(file) {
  let stat = null;
  try {
    stat = await fs.stat(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    const err = new Error(`LOCK_STAT_FAILED:${file}:${error?.code ?? 'stat'}`);
    err.retryable = false;
    err.code = error?.code;
    throw err;
  }
  let meta = null;
  try {
    meta = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!meta || typeof meta !== 'object' || typeof meta.token !== 'string') meta = null;
  } catch {
    meta = null;
  }
  return { meta, stat };
}

/**
 * 判定一把已存在的锁：
 *   alive        持有者进程还活着（同机）→ 只能等
 *   dead         持有者进程已经不在了（同机，确定）→ 可以回收
 *   foreign      别的主机的锁 → 不判过期、不抢，只能人工处理
 *   unreadable   读不出元数据 → 不删（可能是别人的锁，也可能正在写）
 */
export function classifyLock(meta) {
  if (!meta) return 'unreadable';
  if (meta.host !== HOST) return 'foreign';
  if (!Number.isInteger(meta.pid) || meta.pid <= 0) return 'unreadable';
  return pidAlive(meta.pid) ? 'alive' : 'dead';
}

/** 门闩：短持有（毫秒级），用来把「所有对锁文件的增删」串成一条线。 */
async function acquireGate(lockFile, { timeoutMs, owner }) {
  const gate = gatePathFor(lockFile);
  const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  for (;;) {
    let handle = null;
    try {
      handle = await fs.open(gate, 'wx');
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        const err = new Error(`LOCK_FAILED:${gate}:${error?.code ?? 'open'}`);
        err.retryable = false;
        err.code = error?.code;
        throw err;
      }
    }
    if (handle) {
      try {
        await handle.writeFile(JSON.stringify({
          pid: process.pid, host: HOST, token, at: Date.now(), v: LOCK_VERSION,
          ...(owner?.runId ? { runId: String(owner.runId) } : {}),
          ...(owner?.tool ? { tool: String(owner.tool) } : {}),
        }), 'utf8');
      } catch (error) {
        // 门闩内容写不进去：只删自己刚建的那个 inode（必须在关闭句柄之前核对）
        await removeIfSameFile(gate, handle);
        await handle.close().catch(() => {});
        const err = new Error(`LOCK_GATE_WRITE_FAILED:${gate}:${error?.code ?? 'write'}`);
        err.retryable = false;
        err.code = error?.code;
        throw err;
      } finally {
        await handle.close().catch(() => {});
      }
      return { gate, token };
    }

    // 门闩被别人拿着：只有在「持有者进程确实已经死了」时才清掉它
    const snap = await snapshotLock(gate).catch(() => null);
    if (snap && classifyLock(snap.meta) === 'dead') {
      // 清掉之后立刻重试（不睡眠），避免多等一轮
      await fs.unlink(gate).catch(() => {});
      attempt += 1;
      continue;
    }
    if (Date.now() >= deadline) {
      const holder = snap?.meta
        ? `pid=${snap.meta.pid ?? '?'} host=${snap.meta.host ?? '?'}${snap.meta.tool ? ` tool=${snap.meta.tool}` : ''}`
        : '读不出门闩持有者';
      const err = new Error(`LOCK_GATE_TIMEOUT:${gate}（等 ${timeoutMs}ms 未能拿到门闩；持有者 ${holder}）`);
      err.retryable = false;
      throw err;
    }
    await sleep(backoff(attempt));
    attempt += 1;
  }
}

async function releaseGate(gateInfo) {
  if (!gateInfo) return;
  const snap = await snapshotLock(gateInfo.gate).catch(() => null);
  if (!snap) return;
  if (snap.meta?.token !== gateInfo.token) {
    // 门闩已经易主：绝不删别人的
    return;
  }
  await fs.unlink(gateInfo.gate).catch(() => {});
}

/** 只删「与刚打开的句柄是同一个 inode」的文件：防止误删别人刚创建的同名文件。 */
async function removeIfSameFile(file, handle) {
  try {
    if (!handle) return false;
    const mine = await handle.stat().catch(() => null);
    const onPath = await fs.stat(file).catch(() => null);
    if (!mine || !onPath) return false;
    // 同一文件系统上的 inode 号一致就认为是同一个文件；拿不到 ino 的平台（极少数）不删
    if (mine.ino === undefined || onPath.ino === undefined) return false;
    if (mine.ino !== onPath.ino || mine.dev !== onPath.dev) return false;
    await fs.unlink(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 创建锁：先把完整元数据写进临时文件，再用 link() 原子挂到锁名上。
 * link 在目标已存在时抛 EEXIST —— 这正好是「有人在用」的语义，且不会覆盖。
 */
async function createLock(lockFile, token, owner) {
  const meta = {
    v: LOCK_VERSION,
    pid: process.pid,
    host: HOST,
    token,
    at: Date.now(),
    ...(owner?.runId ? { runId: String(owner.runId) } : {}),
    ...(owner?.tool ? { tool: String(owner.tool) } : {}),
  };
  const body = JSON.stringify(meta);
  const tmp = `${lockFile}.tmp-${process.pid}-${crypto.randomBytes(5).toString('hex')}`;
  await fs.writeFile(tmp, body, 'utf8');
  try {
    try {
      await fs.link(tmp, lockFile);
      return { created: true };
    } catch (error) {
      if (error?.code === 'EEXIST') return { created: false, busy: true };
      // 少数文件系统不支持硬链接：退回 wx + 写内容；写失败时只删自己这个 inode
      if (!['EPERM', 'ENOSYS', 'EOPNOTSUPP', 'EXDEV', 'EINVAL'].includes(error?.code)) throw error;
      let handle = null;
      try {
        handle = await fs.open(lockFile, 'wx');
      } catch (fallbackError) {
        if (fallbackError?.code === 'EEXIST') return { created: false, busy: true };
        throw fallbackError;
      }
      try {
        await handle.writeFile(body, 'utf8');
        return { created: true };
      } catch (writeError) {
        await removeIfSameFile(lockFile, handle);
        const err = new Error(`LOCK_META_WRITE_FAILED:${lockFile}:${writeError?.code ?? 'write'}`);
        err.retryable = false;
        err.code = writeError?.code;
        throw err;
      } finally {
        await handle.close().catch(() => {});
      }
    }
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

function holderOf(meta) {
  if (!meta) return '读不出持有者信息';
  return [
    `pid=${meta.pid ?? '?'}`,
    `host=${meta.host ?? '?'}`,
    meta.runId ? `runId=${meta.runId}` : '',
    meta.tool ? `tool=${meta.tool}` : '',
  ].filter(Boolean).join(' ');
}

/**
 * 跨进程锁：拿到返回，拿不到抛错（不伪装成别的错误）。
 * options: { timeoutMs, gateTimeoutMs, owner: { runId, tool } }
 */
export async function withPathLock(target, action, options = {}) {
  const lockFile = lockPathFor(target);
  const askedTimeout = Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : (Number(getEnv('LOCK_TIMEOUT_MS')) || 10_000);
  const timeoutMs = Math.max(0, askedTimeout);
  const gateTimeoutMs = Number.isFinite(options.gateTimeoutMs) ? Math.max(50, options.gateTimeoutMs) : 2_000;
  const owner = options.owner ?? {};

  // 同一进程内先排队：否则两个同进程操作会互相抢同一个锁文件，
  // 一个拿到、另一个等自己释放——等不到，白等到超时。
  return withFileLock(lockFile, async () => {
    const token = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
    const deadline = Date.now() + timeoutMs;
    let attempt = 0;
    let last = { kind: 'unreadable', meta: null };

    for (;;) {
      const gate = await acquireGate(lockFile, { timeoutMs: gateTimeoutMs, owner });
      let acquired = false;
      try {
        // 顺手清掉「创建到一半就崩了」留下的临时文件（不是锁本身，删它不会误伤）
        await sweepLockTemps(lockFile);
        const snap = await snapshotLock(lockFile);
        if (!snap) {
          const created = await createLock(lockFile, token, owner);
          if (created.created) acquired = true;
          else last = { kind: 'alive', meta: null };
        } else {
          const kind = classifyLock(snap.meta);
          last = { kind, meta: snap.meta };
          if (kind === 'dead') {
            // 持有者进程已经不在：在门闩里删掉旧锁并立刻重建
            await fs.unlink(lockFile).catch(() => {});
            const created = await createLock(lockFile, token, owner);
            if (created.created) acquired = true;
            else last = { kind: 'alive', meta: null };
          }
        }
      } finally {
        // 门闩必须在执行 action 之前放掉：action 里的 releaseLock 还要再拿它，
        // 拿着不放会自己等自己，最后只能报 LOCK_GATE_TIMEOUT（实测踩过）。
        await releaseGate(gate);
      }

      if (acquired) {
        try {
          return await action();
        } finally {
          await releaseLock(lockFile, token, { owner });
        }
      }

      if (Date.now() >= deadline) {
        const reason = last.kind === 'foreign'
          ? '持有者来自别的主机，无法验证是否存活（本锁只保证同机互斥；确认无人使用后请手工删除锁文件）'
          : last.kind === 'unreadable'
            ? '锁文件内容读不出来（可能是别的进程刚写入或已损坏）；为避免误删，不自动回收，请人工确认后删除'
            : `持有者仍在运行（${holderOf(last.meta)}）`;
        const err = new Error(`LOCK_TIMEOUT:${lockFile}（等 ${timeoutMs}ms 未获得；${reason}）`);
        err.retryable = false;
        err.state = last.kind;
        throw err;
      }
      await sleep(backoff(attempt));
      attempt += 1;
    }
  });
}

/**
 * 释放：必须核对 token。读不出元数据、token 不匹配 → 一律不删，只留 warn。
 * 为什么这么保守：删错一次就是两个进程同时进临界区，代价比「留一个可疑文件」大得多。
 */
async function releaseLock(lockFile, token, { owner } = {}) {
  let gate = null;
  try {
    gate = await acquireGate(lockFile, { timeoutMs: 2_000, owner });
    const snap = await snapshotLock(lockFile);
    if (!snap) return; // 已经不在了（被当成死锁回收过），无需处理
    if (!snap.meta) {
      console.warn(`[file-lock] 释放时读不出锁元数据，保留不删：${lockFile}`);
      return;
    }
    if (snap.meta.token !== token) {
      console.warn(`[file-lock] 锁已易主，跳过释放：${lockFile}（当前持有者 ${holderOf(snap.meta)}）`);
      return;
    }
    await fs.unlink(lockFile).catch((error) => {
      if (error?.code !== 'ENOENT') console.warn(`[file-lock] 释放锁失败：${lockFile}：${error?.code ?? error}`);
    });
  } finally {
    await releaseGate(gate);
  }
}

/** 清掉本目录下过期的锁临时文件（只认 `<锁名>.tmp-` 前缀，且要求足够旧）。 */
async function sweepLockTemps(lockFile, { olderThanMs = 60_000 } = {}) {
  const dir = path.dirname(lockFile);
  const prefix = `${path.basename(lockFile)}.tmp-`;
  let entries = [];
  try { entries = await fs.readdir(dir); } catch { return; }
  const now = Date.now();
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const file = path.join(dir, name);
    try {
      const stat = await fs.stat(file);
      if (now - stat.mtimeMs < olderThanMs) continue;
      await fs.unlink(file);
    } catch { /* 别人已经清掉 / 正在用 */ }
  }
}

/* ---------------- 交付占位标记 ---------------- */

// 版本号占位需要一个「能认出来是我、还没写完」的标记：
// 用 wx 抢到名字后马上写入它。这样即使进程在写成品前被杀，留下的也不是
// 一个「看起来正常、其实是空文件」的成品，而是可以被识别并清理的待完成占位。
export const PENDING_MARKER = 'myWorkshopPending';

export function pendingMarker(token, extra = {}) {
  return JSON.stringify({ [PENDING_MARKER]: true, token, at: Date.now(), pid: process.pid, ...extra });
}

/** 内容是「我们的占位标记」才算可清理；否则是别人的真实文件，一律不碰。 */
export async function isPendingPlaceholder(file, { olderThanMs = 10 * 60_000 } = {}) {
  let meta = null;
  let stat = null;
  try {
    stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 512) return false;
    meta = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return false;
  }
  if (!meta || meta[PENDING_MARKER] !== true) return false;
  const at = Number(meta.at) || 0;
  return Date.now() - at > olderThanMs;
}

/** 清理某个目标同名的过期占位（只在持有该目标的锁时调用）。返回清掉的文件。 */
export async function sweepStalePlaceholders(target, { olderThanMs = 10 * 60_000 } = {}) {
  const parsed = path.parse(target);
  const dir = parsed.dir;
  const patterns = new RegExp(`^${escapeRegExp(parsed.name)}-v\\d+${escapeRegExp(parsed.ext)}$`);
  const removed = [];
  let entries = [];
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return removed; }
  for (const entry of entries) {
    if (!entry.isFile() || !patterns.test(entry.name)) continue;
    const candidate = path.join(dir, entry.name);
    if (await isPendingPlaceholder(candidate, { olderThanMs })) {
      await fs.rm(candidate, { force: true }).catch(() => {});
      removed.push(candidate);
    }
  }
  return removed;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 仅测试用：把几个内部步骤暴露出来（inode 核对、创建锁、判定），
// 好在不起真进程的情况下断言「不误删别人的文件」这类不变量。
// 生产代码不引用它。
export const __test = { removeIfSameFile, createLock, snapshotLock, classifyLock };
