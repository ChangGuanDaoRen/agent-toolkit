// 能力 read-file：只读磁盘，不写，所以 boundary=observe、writes=false、effect=fs。
// 返回 base64 而不是文本：二进制文件也能原样传下去，解码交给 decode-text。
import { getEnv } from '../core/env.mjs';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import crypto from 'node:crypto';
import { isInside, realResolve } from '../core/paths.mjs';

export async function run(input, ctx) {
  let target = input?.path;
  ctx?.signal?.throwIfAborted?.();

  // 工作区绑定后，read-file 只读工作区本身（以及 AGENT_TOOLKIT_READ_ROOTS 指定的目录）；
  // 系统目录（Windows、Program Files）一律拒。
  const DEFAULT_READ_ROOTS = ['C:/central', 'C:/tools', 'C:/my'];
  const workshop = ctx?.workshopDir;
  if (typeof workshop === 'string' && workshop !== '') {
    const realWorkshop = fsSync.realpathSync.native(workshop);
    const resolved = realResolve(String(target ?? ''), realWorkshop);
    // 读根用执行器起跑时定格的快照（ctx.readRoots）；直接调用时退回环境变量。
    const envRoots = Array.isArray(ctx.readRoots)
      ? ctx.readRoots
      : String(getEnv('READ_ROOTS') ?? '').split(/[;,]/).map((item) => item.trim()).filter(Boolean);
    const extraRoots = (envRoots.length > 0 ? envRoots : DEFAULT_READ_ROOTS)
      .map((root) => { try { return fsSync.realpathSync.native(root); } catch { return null; } })
      .filter(Boolean);
    const allowed = [realWorkshop, ...extraRoots].some((root) => isInside(resolved, root));
    if (!allowed) {
      const err = new Error(`PATH_OUTSIDE_WORKSHOP:${target}（read-file 只能读工作区与 C:/central、C:/tools、C:/my；要放宽就设 AGENT_TOOLKIT_READ_ROOTS）`);
      err.retryable = false;
      throw err;
    }
    target = resolved;
  }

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
