// 能力 append-file：往暂存区的文件尾部追加，boundary=produce、writes=true、effect=fs。
// 为什么需要它：write-file 是整写。JSONL、日志、逐步累积的清单要一条一条加，
// 用 write-file 就得把已有内容读回来、拼好、再整写一遍——既费 token 也容易写坏。
//
// 硬约束与 write-file 一致：只能写本次运行的 stagingDir，路径按真实路径判（junction / symlink 带不出去），
// 越界一个字节都不写。另外两条它自己必须守：
//   1. 不悄悄覆盖原内容——只往尾部加；
//   2. 并发写同一文件要有明确策略：走跨进程锁（core/file-lock.mjs 的 withPathLock）串行；
//      锁只在本工程自己的进程之间有效——编辑器、别的程序不认这把锁，那种情况靠
//      「追加是 O_APPEND 原子写 + 事后读回真实大小」兜住，并在回执里如实标出被外部改动过。
//
// 三个阶段的边界（取消与续跑的正确性全靠它）：
//   A 提交前：参数校验、边界检查、建目录、读末尾字节。此阶段收到取消 → 直接抛 AbortError，
//     磁盘上什么都没有，续跑重做这一步是安全的。
//   B 提交中：实际 append。**不接运行信号**——一旦开始就让它写完，否则「写了一半被取消」
//     会让调用方以为没写、续跑再写一遍，造成静默重复。写失败时如实报告可能已有部分写入。
//   C 提交后：读全文算 sha256。此阶段收到取消**不再抛**：数据已经落盘，若把它报成 cancelled，
//     Runner 会认为这一步没执行，resume 会再追加一次。所以这一步照常返回成功，并标
//     cancelledAfterCommit=true 让调用方知道「取消发生在提交之后」。
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isInside, realResolve } from '../core/paths.mjs';
import { withPathLock } from '../core/file-lock.mjs';

/**
 * 算这一段要写的字节。换行规则（对应任务里那张表）：
 *   原文件末尾有换行 + 追加内容末尾无换行 + newline:true → 追加内容 + '\n'
 *   原文件末尾无换行 + 追加内容末尾无换行 + newline:true → '\n' + 追加内容 + '\n'
 *   原文件末尾无换行 + 追加内容末尾有换行 + newline:true → '\n' + 追加内容
 *   原文件末尾有换行 + 追加内容末尾有换行 + newline:true → 追加内容（不产生多余空行）
 *   newline:false（任意组合）                              → 追加内容原样
 * 空文件（长度 0）不算「末尾无换行」，不需要补分隔换行。
 */
export function buildAppendChunk(payload, { addNewline, fileEndsWithNewline }) {
  if (payload.length === 0) return Buffer.alloc(0);
  const payloadEndsWithNewline = payload[payload.length - 1] === 0x0a;
  if (!addNewline) return Buffer.from(payload);
  // fileEndsWithNewline: true 有换行 / false 没有 / null 文件是空的
  const needLeading = fileEndsWithNewline === false;
  const needTrailing = !payloadEndsWithNewline;
  if (!needLeading && !needTrailing) return Buffer.from(payload);
  return Buffer.concat([
    ...(needLeading ? [Buffer.from('\n')] : []),
    Buffer.from(payload),
    ...(needTrailing ? [Buffer.from('\n')] : []),
  ]);
}

/** 读文件末尾是否有换行：文件为空返回 null。 */
async function fileEndsWithNewline(target, size) {
  if (size === 0) return null;
  const handle = await fsp.open(target, 'r');
  try {
    const tail = Buffer.alloc(1);
    const { bytesRead } = await handle.read(tail, 0, 1, size - 1);
    if (bytesRead === 0) return null;
    return tail[0] === 0x0a;
  } finally {
    await handle.close();
  }
}

async function sizeOf(target) {
  try {
    return (await fsp.stat(target)).size;
  } catch {
    return null;
  }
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

  const buffer = typeof base64 === 'string' ? Buffer.from(base64, 'base64') : Buffer.from(text, 'utf8');
  const addNewline = input?.newline !== false;
  const ensureDir = input?.createDirs !== false;

  /* ---------------- A：提交前（此阶段取消是安全的） ---------------- */
  ctx?.signal?.throwIfAborted?.();
  if (ensureDir) {
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true });
    } catch (error) {
      // EEXIST 只在「那个路径确实是目录」时才没问题（并发步骤刚建过）。
      // 如果那是个文件、或者读不动，就必须报——否则后面会以 LOCK_FAILED:ENOENT
      // 这种看不出原因的方式失败。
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
  } else {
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
      if (cause?.code !== 'ENOENT') {
        const err = new Error(`APPEND_STAT_FAILED:${raw}:${cause?.code ?? 'stat'} ${cause?.message ?? ''}`.trim());
        err.retryable = false;
        err.code = cause?.code;
        throw err;
      }
    }

    const endsWithNewline = await fileEndsWithNewline(target, before).catch(() => null);
    // 读末尾失败就当「不知道」；此时不补分隔换行，避免凭空多出一个空行
    const payload = Buffer.from(buffer);
    const wrote = buildAppendChunk(payload, { addNewline, fileEndsWithNewline: endsWithNewline });

    // 提交点之前最后再确认一次取消：到这里之前磁盘上没有任何变化
    ctx?.signal?.throwIfAborted?.();

    /* ---------------- B：提交中（不接信号，开始就要写完） ---------------- */
    if (wrote.length > 0) {
      try {
        await fsp.appendFile(target, wrote);
      } catch (cause) {
        // 写失败时可能已经写进去一部分（O_APPEND 是单次写，但底层仍可能短写）。
        // 不能报「什么都没写」：把写入前的长度、尝试写入的字节数、失败后的真实长度都带上。
        const afterFail = await sizeOf(target);
        const detail = [
          `APPEND_WRITE_FAILED:${raw}:${cause?.code ?? 'write'}`,
          `（写入前 ${before} 字节，尝试写入 ${wrote.length} 字节`,
          afterFail === null ? '，失败后读不到文件大小' : `，失败后实测 ${afterFail} 字节`,
          '；可能已有部分写入，续跑前请先确认文件内容）',
        ].join('');
        const err = new Error(detail);
        // 不可重试：重试/l盲目续跑都可能重复写入
        err.retryable = false;
        err.code = cause?.code;
        err.committed = 'unknown';
        throw err;
      }
    }

    /* ---------------- C：提交后（取消不再改变结论） ---------------- */
    // 提交之后才算「已写入」，从这里开始的取消只影响「要不要继续等哈希」，不影响结论。
    const committed = true;
    let after = await sizeOf(target);
    if (after === null) after = before + wrote.length;

    // 测试用钩子：在「已写入、尚未算哈希」这个时刻插一刀，用来确定性地模拟
    // 「提交完成后才收到取消」。生产路径不会传它。
    if (typeof ctx?.afterCommit === 'function') await ctx.afterCommit();

    const cancelledAfterCommit = ctx?.signal?.aborted === true;
    let whole;
    try {
      // 故意不传 signal：数据已经落盘，这里被取消也不能把结论翻成「没执行」。
      whole = await fsp.readFile(target);
    } catch (cause) {
      const err = new Error(
        `APPEND_HASH_FAILED:${raw}:${cause?.code ?? 'read'}（内容已写入：写入前 ${before} 字节，写入 ${wrote.length} 字节，当前 ${after} 字节；但整文件读不回来算不了 sha256：${cause?.message ?? ''}）`.trim(),
      );
      err.retryable = false;
      err.code = cause?.code;
      err.committed = committed;
      throw err;
    }

    const actualSize = whole.length;
    return {
      path: target,
      bytes: wrote.length,
      beforeBytes: before,
      afterBytes: actualSize,
      sha256: crypto.createHash('sha256').update(whole).digest('hex'),
      newline: addNewline,
      ...(cancelledAfterCommit ? { cancelledAfterCommit: true } : {}),
      ...(actualSize !== before + wrote.length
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
      newline: { type: 'boolean', description: 'true（默认）时按以下规则补换行：原文件末尾缺换行先补一个分隔换行；追加内容末尾缺换行再补一个' },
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
      cancelledAfterCommit: { type: 'boolean', description: '取消发生在写入之后（数据已落盘，按成功上报，续跑不会重复追加）' },
      concurrentWrite: { type: 'boolean', description: '写入期间文件被别的程序改过（afterBytes 与预期不一致）' },
      expectedBytes: { type: 'number', minimum: 0 },
    },
  },
  run,
};
