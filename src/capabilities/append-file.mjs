// 能力 append-file：往暂存区的文件尾部追加，boundary=produce、writes=true、effect=fs。
// 为什么需要它：write-file 是整写。JSONL、日志、逐步累积的清单要一条一条加，
// 用 write-file 就得把已有内容读回来、拼好、再整写一遍——既费 token 也容易写坏。
//
// 硬约束与 write-file 一致：只能写本次运行的 stagingDir，路径按真实路径判（junction / symlink 带不出去），
// 越界一个字节都不写。另外两条它自己必须守：
//   1. 不悄悄覆盖原内容——只往尾部加；
//   2. 并发写同一文件要有明确策略：本进程内按文件串行（见下面的写锁），
//      跨进程不做承诺：同一 run 只会有一个 worker 进程，跨 run 的 stagingDir 本来就不同。
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isInside, realResolve } from '../core/paths.mjs';

// 同一路径的追加串行化：串行队列比随机覆盖更符合「追加」的预期。
// 键用真实路径，避免 ./a.txt 与 a.txt 各排一队。
const writeChains = new Map();

function withLock(key, action) {
  const previous = writeChains.get(key) ?? Promise.resolve();
  const next = previous.then(action, action);
  // 链上兜住错误，别让一次失败把后面的追加一起卡死
  writeChains.set(key, next.catch(() => {}));
  return next;
}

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

  return withLock(target, async () => {
    ctx?.signal?.throwIfAborted?.();
    // 父目录只在界内建：target 已经判过边界，mkdir 的每个祖先都落在 staging 里
    if (ensureDir) await fsp.mkdir(path.dirname(target), { recursive: true }).catch(() => {});

    let before = 0;
    try {
      before = (await fsp.stat(target)).size;
    } catch (cause) {
      // 只有「文件不存在」可以当新建；权限之类直接报
      if (cause?.code !== 'ENOENT') {
        const err = new Error(`APPEND_FAILED:${raw}:${cause?.code ?? 'stat'}`);
        err.retryable = false;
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
    const after = before + wrote.length;
    // sha256 覆盖追加后的整文件，便于事后对账；大文件只算一次，代价可接受
    const whole = await fsp.readFile(target, { signal: ctx?.signal });
    return {
      path: target,
      bytes: wrote.length,
      beforeBytes: before,
      afterBytes: after,
      sha256: crypto.createHash('sha256').update(whole).digest('hex'),
      newline: addNewline,
    };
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
    },
  },
  run,
};
