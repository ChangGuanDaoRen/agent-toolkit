// 按文件路径的进程内串行锁 + Windows 瞬时错误有界重试。
//
// 为什么需要它：两个能力（append-file、promote-file）都会「对同一个目标做写」。
//   - 进程内并发：同一进程里两条 run / 两个 map 元素同时写同一个文件时，Node 的
//     writeFile / rename 会真的撞上（Windows 上表现为 EPERM / EBUSY，不是覆盖）；
//   - 跨进程：这里管不了，也不假装管得了——跨进程的互斥要靠调用方错开（不同 run 的
//     staging 天然不同）；但「重试几次」能把 Windows 上那种毫秒级的占用抖动吃掉。
//
// 锁的语义：同一条真实路径上的操作排队执行；不同路径互不阻塞。
// 失败不传染：一条操作抛错后，后面的照常执行（否则一次失败会把整条链卡死）。
import fs from 'node:fs/promises';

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
