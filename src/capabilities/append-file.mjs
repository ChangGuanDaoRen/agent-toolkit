// 能力 append-file：往暂存区的文件尾部追加，boundary=produce、writes=true、effect=fs。
// 为什么需要它：write-file 是整写。JSONL、日志、逐步累积的清单要一条一条加，
// 用 write-file 就得把已有内容读回来、拼好、再整写一遍——既费 token 也容易写坏。
//
// 硬约束与 write-file 一致：只能写本次运行的 stagingDir，路径按真实路径判（junction / symlink 带不出去），
// 越界一个字节都不写。另外两条它自己必须守：
//   1. 不悄悄覆盖原内容——只往尾部加；
//   2. 并发写同一文件要有明确策略：同一台机器上，走跨进程锁（core/file-lock.mjs 的 withPathLock）串行；
//      锁只在「本工程自己写的进程」之间有效——编辑器、别的程序不认这把锁，那种情况靠
//      「追加是 O_APPEND 原子写 + 事后读回真实大小」兜住，并在回执里如实标出被外部改动过。
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isInside, realResolve } from '../core/paths.mjs';
import { withPathLock } from '../core/file-lock.mjs';

export async function run(input, ctx) {
  const raw = input?.path;
  const text = input?.text;
  const base64 = input?.base64;
  const stagingDir = ctx?.stagingDir;
  const runDir = ctx?.runDir;

  if (typeof raw !== 'string' || raw === '') throw new Error(`PATH_OUTSIDE_STAGING:${raw}`);
  if (typeof text !== 'string' && typeof base64 !== 'string') {
    const err = new Error('APPEND_NEEDS_PAYLOAD:要给 text（UTF-8 文本）或 base64（原始字节），二选一');
    err.retryable = false;
    throw err;
  }
  if (typeof text === 'string' && typeof base64 === 'string') {
    const err = new Error('APPEND_AMBIGUOUS:text 与 base64 只能给一个');
    err.retryable = false;
    throw err;
  }
  if (raw.includes('$')) {
    const err = new Error(`PATH_LITERAL_DOLLAR:${raw}（路径里不要写 $staging 之类的占位符，直接写相对路径）`);
    err.retryable = false;
    throw err;
  }
  if (typeof stagingDir !== 'string' || typeof runDir !== 'string') {
    throw new Error(`PATH_OUTSIDE_STAGING:${raw}`);
  }

  const realStaging = fs.realpathSync.native(stagingDir);
  const realRun = fs.realpathSync.native(runDir);
  const target = realResolve(raw, stagingDir);
  if (!isInside(target, realStaging) || !isInside(target, realRun)) {
    throw new Error(`PATH_OUTSIDE_STAGING:${raw}`);
  }

  // 内容：文本按 UTF-8，base64 按原始字节
  const buffer = typeof base64 === 'string' ? Buffer.from(base64, 'base64') : Buffer.from(text, 'utf8');
  const addNewline = input?.newline !== false; // 默认补一个换行
  const ensureDir = input?.createDirs !== false; // 默认允许建父目录（仍在 staging 内）

  ctx?.signal?.throwIfAborted?.();
  // 父目录只在界内建：target 已经判过边界，mkdir 的每个祖先都落在 staging 里。
  // 必须放在取锁之前——锁文件就建在目标同目录，目录不存在就没法落锁。
  // EEXIST 可以吞（别的步骤刚建过）；权限不足、磁盘满、不是目录这些必须如实报——
  // 以前一律 catch 成空函数，结果后面 append 报一个不相干的 ENOENT，排错方向全错。
  if (ensureDir) {
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true });
    } catch (error) {
      // EEXIST 只在「那个路径确实是目录」时才没问题（并发步骤刚建过）。
      // 如果那是个文件、或者读不动，就必须报——否则后面会以 LOCK_FAILED:ENOENT
      // 这种看不出原因的方式失败（实测就是这么暴露的）。
      let isDir = false;
      if (error?.code === 'EEXIST') {
        isDir = await fsp.stat(path.dirname(target)).then((stat) => stat.isDirectory()).catch(() => false);
      }
      if (!isDir) {
        const err = new Error(
          `APPEND_MKDIR_FAILED:${path.dirname(target)}:${error?.code ?? 'mkdir'} ${error?.message ?? ''}`.trim(),
        );
        err.retryable = false;
        err.code = error?.code;
        throw err;
      }
    }
  }

  if (!ensureDir) {
    const dirStat = await fsp.stat(path.dirname(target)).catch(() => null);
    if (!dirStat) {
      const err = new Error(`APPEND_DIR_MISSING:${path.dirname(target)}（createDirs=false，父目录不存在）`);
      err.retryable = false;
      throw err;
    }
  }

  return withPathLock(target, async () => {
    ctx?.signal?.throwIfAborted?.();
    let before = 0;
    try {
      before = (await fsp.stat(target)).size;
    } catch (cause) {
      // 只有「文件不存在」可以当新建；权限之类直接报
      if (cause?.code !== 'ENOENT') {
        const err = new Error(`APPEND_STAT_FAILED:${raw}:${cause?.code ?? 'stat'} ${cause?.message ?? ''}`.trim());
        err.retryable = false;
        err.code = cause?.code;
        throw err;
      }
    }

    // 末尾换行：小文件直接读最后两个字节判断，避免整文件读进内存
    const payload = Buffer.from(buffer);
    let wrote = payload;
    if (addNewline && payload.length > 0 && payload[payload.length - 1] !== 0x0a) {
      // 已经有内容且末尾不是换行时先补一个，避免两条记录粘在一行
      let needsLeading = false;
      if (before > 0) {
        const handle = await fsp.open(target, 'r');
        try {
          const tail = Buffer.alloc(2);
          const { bytesRead } = await handle.read(tail, 0, 2, Math.max(0, before - 2));
          needsLeading = bytesRead === 0 || tail[bytesRead - 1] !== 0x0a;
        } finally {
          await handle.close();
        }
      }
      wrote = needsLeading ? Buffer.concat([Buffer.from('\n'), payload, Buffer.from('\n')])
        : Buffer.concat([payload, Buffer.from('\n')]);
    }

    await fsp.appendFile(target, wrote, { signal: ctx?.signal });

    // 真实大小：不能假定 before + wrote.length 就是磁盘上的字节数——别的程序可能同时改过这个文件。
    // 这里以 stat 结果为准；与预期不一致时在回执里明确标出来（不静默）。
    let actual = before + wrote.length;
    try {
      actual = (await fsp.stat(target)).size;
    } catch {
      // stat 读不到就退回预期值；下面读全文算 sha 时还会再暴露一次
    }

    // sha256 覆盖追加后的整文件，便于事后对账。
    // 若读不回来（权限 / 盘错），不能说「追加失败」——字节已经写进去了；
    // 也不能装作成功而没有 sha：单独报 APPEND_HASH_FAILED，并把已写入的字节数写进消息。
    let whole;
    try {
      whole = await fsp.readFile(target, { signal: ctx?.signal });
    } catch (cause) {
      if (cause?.name === 'AbortError') throw cause;
      const err = new Error(
        `APPEND_HASH_FAILED:${raw}:${cause?.code ?? 'read'}（内容已追加 ${wrote.length} 字节，但整文件读不回来算不了 sha256：${cause?.message ?? ''}）`.trim(),
      );
      err.retryable = false;
      err.code = cause?.code;
      throw err;
    }

    return {
      path: target,
      bytes: wrote.length,
      beforeBytes: before,
      afterBytes: actual,
      sha256: crypto.createHash('sha256').update(whole).digest('hex'),
      newline: addNewline,
      ...(actual !== before + wrote.length
        ? { concurrentWrite: true, expectedBytes: before + wrote.length }
        : {}),
    };
  }, {
    owner: { runId: ctx?.runId, tool: 'append-file' },
    ...(Number.isFinite(ctx?.lockTimeoutMs) ? { timeoutMs: ctx.lockTimeoutMs } : {}),
  });
}

export const contract = {
  id: 'append-file',
  boundary: 'produce',
  effect: 'fs',
  reversible: true,
  writes: true,
  inputSchema: {
    type: 'object',
    required: ['path'],
    additionalProperties: false,
    properties: {
      path: { type: 'string', description: '要追加的文件；相对路径以 stagingDir 为基准' },
      text: { type: 'string', description: '追加的 UTF-8 文本（与 base64 二选一）' },
      base64: { type: 'string', description: '追加的原始字节，base64 编码（与 text 二选一）' },
      newline: { type: 'boolean', description: 'true（默认）时在末尾补换行；false 时原样接在后面' },
      createDirs: { type: 'boolean', description: 'true（默认）时允许创建缺失的父目录（仍在 staging 内）' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['path', 'bytes', 'beforeBytes', 'afterBytes', 'sha256', 'newline'],
    additionalProperties: false,
    properties: {
      path: { type: 'string' },
      bytes: { type: 'number', minimum: 0 },
      beforeBytes: { type: 'number', minimum: 0 },
      afterBytes: { type: 'number', minimum: 0 },
      sha256: { type: 'string' },
      newline: { type: 'boolean' },
      concurrentWrite: { type: 'boolean', description: '写入期间文件被别的程序改过（afterBytes 与预期不一致）' },
      expectedBytes: { type: 'number', minimum: 0 },
    },
  },
  run,
};
