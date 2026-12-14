// 按目标路径的写锁：进程内串行 + 跨进程文件锁 + Windows 瞬时错误有界重试。
//
// 为什么要有第二层：每条 run 默认交给独立 detached worker（见 core/worker.mjs），
// 所以两条 run 完全不共享内存里的 Map。以前只有进程内队列，两个 worker 同时向车间里
// 同一个文件交付时，谁也不挡谁：
//   - overwrite：各自读旧、各自备份、各自 rename，后完成的那条静默盖掉前一条，两条都报成功；
//   - version  ：各自 stat 再挑版本号，可能同时选中 -v2。
// 现在补一层「锁文件」，让跨进程也排队：
//   - 排他创建（open 'wx'）拿到锁，锁文件里写持有者（pid、主机、runId、工具、时间、token）；
//   - 拿不到就有界等待（退避 + 抖动），超时如实报 LOCK_TIMEOUT，带持有者信息；
//   - 持有者明显死掉（同机 pid 不在）或超龄（跨机只能按时间）就把锁「让开」再抢，
//     让开用 rename 而不是直接 unlink，避免把别人刚建的新锁删掉；
//   - 释放时核对 token，只删自己那份；不是自己的锁绝不删。
//
// 边界要说清：这是「协作式」锁，不是操作系统强制锁。第三方程序（编辑器、git）不认它；
// 进程被 SIGKILL 时锁文件会留下，靠上面的过期/让开机制恢复。
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const chains = new Map(); // key -> { tail, count }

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

// 当前有多少条路径在排队（测试用）
export function lockSize() {
  return chains.size;
}

// Windows 上目标文件被杀毒 / 索引服务短暂占用时的错误码；都是有界的瞬时错误，值得重试几次。
const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);

/**
 * 重命名，遇到 Windows 瞬时占用错误时短暂重试。
 * 为什么不是「失败就绕过」：这些错误码也可能是真的没有权限；所以只重试有限次，
 * 最后仍失败就原样抛出，让调用方看到真实的 errno（不伪装成成功）。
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

const HOST = os.hostname();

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

async function readLockMeta(lockFile) {
  try {
    const text = await fs.readFile(lockFile, 'utf8');
    const meta = JSON.parse(text);
    return meta && typeof meta === 'object' ? meta : null;
  } catch {
    return null;
  }
}

/** 这把锁还能不能等：同机看 pid 是否还在，跨机只能看时间。 */
async function lockIsStale(lockFile, meta, staleMs, hardStaleMs) {
  let mtimeMs = Date.now();
  try { mtimeMs = (await fs.stat(lockFile)).mtimeMs; } catch { return false; }
  const at = Number(meta?.at) || mtimeMs;
  const age = Date.now() - at;
  if (meta?.host === HOST) {
    if (!pidAlive(Number(meta?.pid))) return true;
    return age > hardStaleMs;
  }
  // 别的机器（或读不出 meta）只能按时间判：先给一个较短的宽限，再看硬上限
  return age > Math.max(staleMs, hardStaleMs);
}

/** 把过期锁让开：rename 成自己的名字再删，避免删掉别人刚抢到的新锁。 */
async function breakStaleLock(lockFile, token) {
  const aside = `${lockFile}.stale-${token}`;
  try {
    await fs.rename(lockFile, aside);
  } catch {
    return false; // 别人先一步让开了
  }
  await fs.rm(aside, { force: true }).catch(() => {});
  return true;
}

let sweepWarnedAt = 0;
function warnOnce(message) {
  const now = Date.now();
  if (now - sweepWarnedAt < 60_000) return;
  sweepWarnedAt = now;
  console.warn(`[file-lock] ${message}`);
}

/**
 * 跨进程锁：拿到返回，拿不到抛 LOCK_TIMEOUT（带持有者信息，不伪装成别的错误）。
 * owner 里的字段只用于诊断：{ runId, tool }。
 */
export async function withPathLock(target, action, options = {}) {
  const lockFile = lockPathFor(target);
  // 等待上限：调用方显式给 > 环境变量 MY_WORKSHOP_LOCK_TIMEOUT_MS > 默认 10 秒。
  // 有界是硬要求：等不到必须报错，不能一直挂着。
  const askedTimeout = Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : (Number(process.env.MY_WORKSHOP_LOCK_TIMEOUT_MS) || 10_000);
  const timeoutMs = Math.max(0, askedTimeout);
  const staleMs = Number.isFinite(options.staleMs) ? Math.max(200, options.staleMs) : 30_000;
  const hardStaleMs = Number.isFinite(options.hardStaleMs) ? Math.max(staleMs, options.hardStaleMs) : 10 * 60_000;
  const owner = options.owner ?? {};

  // 同一进程内先排队：否则两个同进程操作会互相抢同一个锁文件，
  // 一个拿到、另一个等自己释放——等不到，白等到超时。
  return withFileLock(lockFile, async () => {
    const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const deadline = Date.now() + timeoutMs;
    let delay = 15;
    let lastHolder = null;

    for (;;) {
      let handle = null;
      try {
        handle = await fs.open(lockFile, 'wx');
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          // 目录不可写、磁盘满之类：不是「有人在用」，如实报原始错误码
          const err = new Error(`LOCK_FAILED:${lockFile}:${error?.code ?? 'open'}`);
          err.retryable = false;
          err.code = error?.code;
          throw err;
        }
      }
      if (handle) {
        try {
          const meta = {
            pid: process.pid,
            host: HOST,
            token,
            at: Date.now(),
            ...(owner.runId ? { runId: String(owner.runId) } : {}),
            ...(owner.tool ? { tool: String(owner.tool) } : {}),
          };
          await handle.writeFile(JSON.stringify(meta), 'utf8');
        } finally {
          await handle.close().catch(() => {});
        }
        try {
          return await action();
        } finally {
          await releaseLock(lockFile, token);
        }
      }

      // 有人持有：判断是不是过期锁
      const meta = await readLockMeta(lockFile);
      lastHolder = meta ?? lastHolder;
      if (await lockIsStale(lockFile, meta, staleMs, hardStaleMs)) {
        if (await breakStaleLock(lockFile, token)) continue; // 立刻重抢，不等待
      }
      if (Date.now() >= deadline) {
        const holder = lastHolder
          ? `pid=${lastHolder.pid ?? '?'} host=${lastHolder.host ?? '?'}${lastHolder.runId ? ` runId=${lastHolder.runId}` : ''}${lastHolder.tool ? ` tool=${lastHolder.tool}` : ''}`
          : '读不到持有者信息';
        const err = new Error(`LOCK_TIMEOUT:${lockFile}（等 ${timeoutMs}ms 未获得；持有者 ${holder}）`);
        // 交付类操作不可重试：重试会把「有人在写」变成「覆盖别人的结果」
        err.retryable = false;
        throw err;
      }
      // 退避 + 抖动：多个等待者不要同步醒来一起抢
      const wait = Math.min(delay, Math.max(1, deadline - Date.now())) * (0.7 + Math.random() * 0.6);
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.round(wait))));
      delay = Math.min(200, Math.round(delay * 1.6));
    }
  });
}

/** 只删自己那份锁：token 对不上就说明锁已易主（过期让开或别人重建），绝不删。 */
async function releaseLock(lockFile, token) {
  const meta = await readLockMeta(lockFile);
  if (meta && meta.token !== token) {
    warnOnce(`锁已易主，跳过释放：${lockFile}（持有者 pid=${meta.pid ?? '?'}）`);
    return;
  }
  try {
    await fs.unlink(lockFile);
  } catch (error) {
    if (error?.code !== 'ENOENT') warnOnce(`释放锁失败：${lockFile}：${error?.code ?? error}`);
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
