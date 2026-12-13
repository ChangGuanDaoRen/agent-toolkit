// 能力 write-file：唯一往暂存区落盘的能力，boundary=produce（只能写 stagingDir）、effect=fs。
// 硬约束：路径按「实际路径」判断，junction / symlink 也带不出去；越界一个字节都不写。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { isInside, realResolve } from '../core/paths.mjs';

export async function run(input, ctx) {
  const raw = input?.path;
  const base64 = input?.base64;
  const stagingDir = ctx?.stagingDir;
  const runDir = ctx?.runDir;

  if (typeof raw !== 'string' || raw === '' || typeof base64 !== 'string') {
    throw new Error(`PATH_OUTSIDE_STAGING:${raw}`);
  }
  // 常见误解：把 $staging 当成占位符写进路径。这里没有这种占位符，路径本来就是相对暂存区的。
  if (raw.includes('$')) {
    const err = new Error(`PATH_LITERAL_DOLLAR:${raw}（路径里不要写 $staging 之类的占位符，直接写相对路径）`);
    err.retryable = false;
    throw err;
  }
  if (typeof stagingDir !== 'string' || typeof runDir !== 'string') {
    throw new Error(`PATH_OUTSIDE_STAGING:${raw}`);
  }

  // 三段都取真实路径：暂存区本身、整次运行的目录、以及这次要写的目标
  const realStaging = fs.realpathSync.native(stagingDir);
  const realRun = fs.realpathSync.native(runDir);
  const target = realResolve(raw, stagingDir);

  // 双重判断：
  // 1. 目标必须在真实暂存区里——挡掉 staging 内部指到界外的 junction；
  // 2. 目标还必须在真实运行目录里——挡掉「暂存区本身被换成 junction」这种整体穿墙。
  if (!isInside(target, realStaging) || !isInside(target, realRun)) {
    throw new Error(`PATH_OUTSIDE_STAGING:${raw}`);
  }

  // 边界过了才允许碰文件系统，mkdir 也只会发生在界内
  ctx?.signal?.throwIfAborted?.();
  const buf = Buffer.from(base64, 'base64');
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, buf, { signal: ctx?.signal });

  return {
    path: target,
    bytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

export const contract = {
  id: 'write-file',
  boundary: 'produce',
  effect: 'fs',
  reversible: true,
  writes: true,
  inputSchema: {
    type: 'object',
    required: ['path', 'base64'],
    additionalProperties: false,
    properties: {
      path: { type: 'string', description: '目标路径；绝对路径须落在 stagingDir 内，相对路径以 stagingDir 为基准' },
      base64: { type: 'string', description: '要写入的字节，base64 编码' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['path', 'bytes', 'sha256'],
    additionalProperties: false,
    properties: {
      path: { type: 'string' },
      bytes: { type: 'number', minimum: 0 },
      sha256: { type: 'string' },
    },
  },
  run,
};
