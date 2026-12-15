// 能力 delete-path：默认进回收站，不做永久删除。
// boundary=organize（只碰 workshopDir），writes=true，effect=fs，不可重复执行。
//
// 为什么默认是回收站：删除是不可逆操作，而工作流是机械执行的，一次参数写错就是永久丢文件。
// 这里的删除一律是「搬到 .agent-toolkit/trash（兼容 .my-workshop）/<runId>/」，并写一份清单（原路径、时间、
// 哈希、来源运行、大小），要恢复就把它搬回去。永久清空不属于普通工作流能力。
//
// 硬边界：
//   - 只允许工作区授权根内的相对路径；
//   - 不允许删 .my-workshop 自身（运行数据、回收站都在这）；
//   - 目录删除必须显式 recursive:true，且支持 dryRun 先看要删什么；
//   - 正在被本次运行当作 staging/output 用的路径不碰。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { isInside, realResolve } from '../core/paths.mjs';

const RESERVED_NAMES = ['.agent-toolkit', '.my-workshop'];
function reservedRootOf(realWorkshop) {
  for (const name of RESERVED_NAMES) {
    const dir = path.join(realWorkshop, name);
    if (fs.existsSync(dir)) return { name, dir };
  }
  return { name: RESERVED_NAMES[0], dir: path.join(realWorkshop, RESERVED_NAMES[0]) };
}
function inReserved(realWorkshop, target) {
  return RESERVED_NAMES.some((name) => isInside(target, path.join(realWorkshop, name)));
}

async function sha256Of(target) {
  const hash = crypto.createHash('sha256');
  const handle = await fsp.open(target, 'r');
  try {
    const stream = handle.createReadStream();
    for await (const chunk of stream) hash.update(chunk);
  } finally {
    await handle.close().catch(() => {});
  }
  return hash.digest('hex');
}

/** 递归列出将受影响的条目（dry-run 与清理都要用）。 */
async function collect(target, stat) {
  if (stat.isFile()) return [{ path: target, type: 'file', bytes: stat.size }];
  const entries = await fsp.readdir(target, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const child = path.join(target, entry.name);
    const childStat = await fsp.stat(child).catch(() => null);
    if (!childStat) continue;
    out.push(...await collect(child, childStat));
  }
  return out;
}

/** 回收站里的唯一落点：保留相对路径结构，避免两个同名文件互相覆盖。 */
async function trashTarget(trashRoot, relFromWorkshop) {
  let candidate = path.join(trashRoot, relFromWorkshop);
  if (!(await fsp.stat(candidate).then(() => true).catch(() => false))) return candidate;
  for (let index = 2; index < 1000; index += 1) {
    const next = `${candidate}~${index}`;
    if (!(await fsp.stat(next).then(() => true).catch(() => false))) return next;
  }
  throw new Error(`TRASH_TOO_MANY_COLLISIONS:${relFromWorkshop}`);
}

export async function run(input, ctx) {
  const rawPath = input?.path;
  const workshopDir = ctx?.workshopDir;
  if (typeof rawPath !== 'string' || rawPath === '') {
    const err = new Error('DELETE_NO_PATH:要给 path（要删的文件或目录，相对工作区根）');
    err.retryable = false;
    throw err;
  }
  if (typeof workshopDir !== 'string' || workshopDir === '') {
    const err = new Error('DELETE_NO_WORKSHOP:没有工作区根；delete-path 只能在工作区里用');
    err.retryable = false;
    throw err;
  }

  const realWorkshop = fs.realpathSync.native(workshopDir);
  const target = realResolve(rawPath, realWorkshop);
  if (!isInside(target, realWorkshop)) throw new Error(`PATH_OUTSIDE_WORKSHOP:${rawPath}`);
  if (target === realWorkshop) {
    const err = new Error('DELETE_WORKSHOP_ROOT:不能删工作区根本身');
    err.retryable = false;
    throw err;
  }
  const reserved = reservedRootOf(realWorkshop);
  const reservedRoot = reserved.dir;
  if (inReserved(realWorkshop, target)) {
    const err = new Error(`DELETE_RESERVED:${reserved.name} 是运行数据与回收站自身，不允许删`);
    err.retryable = false;
    throw err;
  }
  // 本次运行的输入 / 暂存 / 输出区不碰（它们在 .my-workshop 下，正常也到不了这里，双保险）
  for (const key of ['inputDir', 'stagingDir', 'logsDir']) {
    const dir = ctx?.[key];
    if (typeof dir === 'string' && dir !== '' && isInside(target, dir)) {
      const err = new Error(`DELETE_ACTIVE_RUN_PATH:${rawPath} 在本次运行的 ${key} 里，不能删`);
      err.retryable = false;
      throw err;
    }
  }

  const stat = await fsp.stat(target).catch(() => null);
  if (!stat) {
    const err = new Error(`DELETE_MISSING:${rawPath}`);
    err.retryable = false;
    throw err;
  }
  const isDir = stat.isDirectory();
  const recursive = input?.recursive === true;
  const dryRun = input?.dryRun === true;

  if (isDir && !recursive) {
    const err = new Error('DELETE_NEED_RECURSIVE:这是目录，删除要显式 recursive:true（先 dryRun:true 看会删掉什么）');
    err.retryable = false;
    throw err;
  }

  const affected = await collect(target, stat);
  const totalBytes = affected.reduce((sum, item) => sum + (item.bytes ?? 0), 0);

  if (dryRun) {
    return {
      path: target,
      type: isDir ? 'dir' : 'file',
      dryRun: true,
      deleted: false,
      entries: affected.length,
      bytes: totalBytes,
      items: affected.slice(0, 200).map((item) => ({ path: path.relative(realWorkshop, item.path).split(path.sep).join('/'), bytes: item.bytes })),
      truncated: affected.length > 200,
    };
  }

  ctx?.signal?.throwIfAborted?.();

  // 回收站放在 .agent-toolkit/trash（兼容 .my-workshop）/<runId>/，保留原相对路径结构
  const runId = typeof ctx?.runId === 'string' && ctx.runId !== '' ? ctx.runId : 'manual';
  const trashRoot = path.join(reservedRoot, 'trash', runId);
  await fsp.mkdir(trashRoot, { recursive: true });
  const relFromWorkshop = path.relative(realWorkshop, target);
  const destination = await trashTarget(trashRoot, relFromWorkshop);

  // 哈希：单文件算内容哈希；目录算「路径+大小」的清单哈希，能证明这棵树没变
  let sha256 = '';
  if (!isDir) sha256 = await sha256Of(target);
  else {
    const manifest = affected.map((item) => `${path.relative(realWorkshop, item.path).split(path.sep).join('/')}:${item.bytes}`).sort().join('\n');
    sha256 = crypto.createHash('sha256').update(manifest).digest('hex');
  }

  await fsp.mkdir(path.dirname(destination), { recursive: true });
  try {
    await fsp.rename(target, destination);
  } catch (cause) {
    if (cause?.code !== 'EXDEV') throw cause;
    await fsp.cp(target, destination, { recursive: true });
    await fsp.rm(target, { recursive: true, force: true });
  }

  // 清单：把「原路径、时间、哈希、来源运行」写进回收站所在目录，恢复时靠它对回去
  const entry = {
    originalPath: target,
    relativePath: relFromWorkshop.split(path.sep).join('/'),
    type: isDir ? 'dir' : 'file',
    bytes: totalBytes,
    entries: affected.length,
    sha256,
    deletedAt: new Date().toISOString(),
    runId,
    trashPath: destination,
  };
  const manifestPath = path.join(trashRoot, 'manifest.jsonl');
  await fsp.appendFile(manifestPath, `${JSON.stringify(entry)}\n`, 'utf8');

  return {
    path: target,
    type: isDir ? 'dir' : 'file',
    deleted: true,
    recoverable: true,
    entries: affected.length,
    bytes: totalBytes,
    sha256,
    trashPath: destination,
    manifestPath,
    runId,
  };
}

export const contract = {
  id: 'delete-path',
  boundary: 'organize',
  effect: 'fs',
  reversible: true,
  writes: true,
  inputSchema: {
    type: 'object',
    required: ['path'],
    additionalProperties: false,
    properties: {
      path: { type: 'string', description: '要删的文件或目录；相对路径以工作区根为基准' },
      recursive: { type: 'boolean', description: '删目录必须显式 true（先 dryRun 看清楚）' },
      dryRun: { type: 'boolean', description: 'true 时只列出会删哪些，不动文件' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['path', 'type', 'deleted'],
    additionalProperties: false,
    properties: {
      path: { type: 'string' },
      type: { type: 'string', enum: ['file', 'dir'] },
      deleted: { type: 'boolean' },
      dryRun: { type: 'boolean' },
      recoverable: { type: 'boolean' },
      entries: { type: 'number', minimum: 0 },
      bytes: { type: 'number', minimum: 0 },
      sha256: { type: 'string' },
      trashPath: { type: 'string' },
      manifestPath: { type: 'string' },
      runId: { type: 'string' },
      items: {
        type: 'array',
        items: {
          type: 'object',
          required: ['path', 'bytes'],
          additionalProperties: false,
          properties: { path: { type: 'string' }, bytes: { type: 'number', minimum: 0 } },
        },
      },
      truncated: { type: 'boolean' },
    },
  },
  run,
};
