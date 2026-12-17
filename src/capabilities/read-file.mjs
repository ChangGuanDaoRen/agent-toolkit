// 能力 read-file：只读磁盘，不写，所以 boundary=observe、writes=false、effect=fs。
// 返回 base64 而不是文本：二进制文件也能原样传下去，解码交给 decode-text。
import { getEnv } from '../core/env.mjs';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import crypto from 'node:crypto';
import { assertNotSecretPath, realResolve } from '../core/paths.mjs';

export async function run(input, ctx) {
  let target = input?.path;
  ctx?.signal?.throwIfAborted?.();

  // 所有委员全盘可读（仍受 Windows ACL 限制），只排除秘密目录；工作区只作为相对路径基准，不是读取边界。
  const workshop = typeof ctx?.workshopDir === 'string' && ctx.workshopDir !== '' ? ctx.workshopDir : null;
  const base = workshop || (Array.isArray(ctx?.readRoots) && ctx.readRoots[0]) || process.cwd();
  const resolved = realResolve(String(target ?? ''), base);
  assertNotSecretPath(resolved);
  target = resolved;

  try {
    const buf = await fs.readFile(target, { signal: ctx?.signal });
    return {
      base64: buf.toString('base64'),
      bytes: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
  } catch (cause) {
    if (cause?.name === 'AbortError') throw cause;
    // 把 errno 翻成一句人话：Agent不用再去猜是路径错、权限错还是给了目录。
    // 2026-12-12：会话里 8 次 read 失败只报 READ_FAILED，Agent只能反复试路径。
    const reason = cause?.code === 'ENOENT' ? '路径不存在'
      : cause?.code === 'EISDIR' ? '这是目录，不是文件'
      : cause?.code === 'EACCES' || cause?.code === 'EPERM' ? '没有读取权限'
      : cause?.code === 'EBUSY' ? '文件被占用'
      : (cause?.code ?? '读取失败');
    const err = new Error(`READ_FAILED:${target}:${reason}`);
    err.retryable = false;
    throw err;
  }
}

export const contract = {
  id: 'read-file',
  boundary: 'observe',
  effect: 'fs',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['path'],
    additionalProperties: false,
    properties: {
      path: { type: 'string', description: '要读的绝对路径' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['base64', 'bytes', 'sha256'],
    additionalProperties: false,
    properties: {
      base64: { type: 'string' },
      bytes: { type: 'number', minimum: 0 },
      sha256: { type: 'string' },
    },
  },
  run,
};
