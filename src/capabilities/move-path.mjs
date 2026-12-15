// 能力 move-path：在工作区授权根内把一个文件/目录挪到另一个位置。
// boundary=organize（只能碰 workshopDir），writes=true，effect=fs，不可重复执行。
//
// 为什么不是任意 rename：工作区里「整理产物」是真实需求（把 draft 挪进 archive/、按日期归档），
// 但一个能对任意路径 rename 的接口就是任意破坏能力。这里的硬边界：
//   - 源与目标都必须落在 workshopDir 真实路径之内（junction / symlink 展开后判）；
//   - 不允许把东西挪进 .my-workshop（那是运行数据，不是业务文件）；
//   - 同名冲突默认换版本号、不覆盖；要覆盖必须显式 onConflict:'overwrite' 且先备份。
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

/** 同目录同名时生成 report-v2.txt / report-v3.txt，不覆盖已有文件。 */
async function versionedName(target) {
  const dir = path.dirname(target);
  const ext = path.extname(target);
  const stem = path.basename(target, ext);
  for (let index = 2; index < 1000; index += 1) {
    const candidate = path.join(dir, `${stem}-v${index}${ext}`);
    if (!(await fsp.stat(candidate).then(() => true).catch(() => false))) return candidate;
  }
  throw new Error(`MOVE_TOO_MANY_VERSIONS:${target}`);
}

export async function run(input, ctx) {
  const from = input?.path;
  const to = input?.to;
  const workshopDir = ctx?.workshopDir;
  if (typeof from !== 'string' || from === '') {
    const err = new Error('MOVE_NO_PATH:要给 path（要移动的文件或目录）');
    err.retryable = false;
    throw err;
  }
  if (typeof to !== 'string' || to === '') {
    const err = new Error('MOVE_NO_TO:要给 to（移到哪里，相对工作区根）');
    err.retryable = false;
    throw err;
  }
  if (typeof workshopDir !== 'string' || workshopDir === '') {
    const err = new Error('MOVE_NO_WORKSHOP:没有工作区根；move-path 只能在工作区里用');
    err.retryable = false;
    throw err;
  }

  const realWorkshop = fs.realpathSync.native(workshopDir);
  const source = realResolve(from, realWorkshop);
  const target = realResolve(to, realWorkshop);
  if (!isInside(source, realWorkshop)) throw new Error(`PATH_OUTSIDE_WORKSHOP:${from}`);
  if (!isInside(target, realWorkshop)) throw new Error(`PATH_OUTSIDE_WORKSHOP:${to}`);
  // 运行数据不是业务文件：搬进 .my-workshop 会让下一次运行把成品当成垃圾
  if (inReserved(realWorkshop, target) || inReserved(realWorkshop, source)) {
    const err = new Error(`MOVE_RESERVED:${reservedRootOf(realWorkshop).name} 是运行数据目录，不参与业务搬运`);
    err.retryable = false;
    throw err;
  }
  if (source === target) {
    const err = new Error(`MOVE_SAME_PATH:源和目标是同一个位置（${from}）`);
    err.retryable = false;
    throw err;
  }
  // 不能把目录搬进它自己的子目录里（会把整棵树弄丢）
  if (isInside(target, source)) {
    const err = new Error(`MOVE_INTO_SELF:不能把 ${from} 移到它自己的子路径里`);
    err.retryable = false;
    throw err;
  }

  const sourceStat = await fsp.stat(source).catch(() => null);
  if (!sourceStat) {
    const err = new Error(`MOVE_SOURCE_MISSING:${from}`);
    err.retryable = false;
    throw err;
  }

  ctx?.signal?.throwIfAborted?.();

  const conflict = await fsp.stat(target).then(() => true).catch(() => false);
  let finalTarget = target;
  let backup = '';
  let renamed = false;
  const mode = ['overwrite', 'fail'].includes(input?.onConflict) ? input.onConflict : 'version';
  if (conflict && mode === 'fail') {
    const err = new Error(`FILE_EXISTS:${to}`);
    err.retryable = false;
    throw err;
  }
  if (conflict && mode === 'version') {
    finalTarget = await versionedName(target);
    renamed = true;
  }
  if (conflict && mode === 'overwrite') {
    // 覆盖前留备份：搬完发现覆盖错了还能挽回（备份落在目标同目录，带时间戳）
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backup = path.join(path.dirname(target), `.${path.basename(target)}.bak-${stamp}`);
    await fsp.rename(target, backup).catch(async () => {
      await fsp.copyFile(target, backup);
      await fsp.rm(target, { force: true });
    });
  }

  // 大小与哈希：文件在移动前算；目录只给条目数（递归哈希没意义也慢）
  let bytes = 0;
  let sha256 = '';
  let fileCount = null;
  if (sourceStat.isFile()) {
    bytes = sourceStat.size;
    sha256 = await sha256Of(source);
  } else if (sourceStat.isDirectory()) {
    // 只数文件：readdir recursive 会把目录也列出来，报「几条」时按文件数更符合直觉
    const entries = await fsp.readdir(source, { recursive: true, withFileTypes: true });
    fileCount = entries.filter((entry) => entry.isFile()).length;
  }

  await fsp.mkdir(path.dirname(finalTarget), { recursive: true });
  try {
    // 同盘 rename 是原子的；跨盘会抛 EXDEV，退回「复制再删」
    await fsp.rename(source, finalTarget);
  } catch (cause) {
    if (cause?.code !== 'EXDEV') throw cause;
    await fsp.cp(source, finalTarget, { recursive: true, errorOnExist: true });
    await fsp.rm(source, { recursive: true, force: true });
  }

  return {
    from: source,
    to: finalTarget,
    type: sourceStat.isDirectory() ? 'dir' : 'file',
    bytes,
    ...(sha256 ? { sha256 } : {}),
    ...(fileCount !== null ? { fileCount } : {}),
    renamed,
    ...(backup ? { backup } : {}),
  };
}

export const contract = {
  id: 'move-path',
  boundary: 'organize',
  effect: 'fs',
  reversible: true,
  writes: true,
  inputSchema: {
    type: 'object',
    required: ['path', 'to'],
    additionalProperties: false,
    properties: {
      path: { type: 'string', description: '要移动的文件或目录；相对路径以工作区根为基准' },
      to: { type: 'string', description: '移动到哪；相对路径以工作区根为基准' },
      onConflict: {
        type: 'string',
        enum: ['version', 'overwrite', 'fail'],
        description: '目标已存在时：version（默认，改名加 -v2）／overwrite（先备份再覆盖）／fail（直接报 FILE_EXISTS）',
      },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['from', 'to', 'type', 'bytes', 'renamed'],
    additionalProperties: false,
    properties: {
      from: { type: 'string' },
      to: { type: 'string' },
      type: { type: 'string', enum: ['file', 'dir'] },
      bytes: { type: 'number', minimum: 0 },
      sha256: { type: 'string' },
      fileCount: { type: 'number', minimum: 0 },
      renamed: { type: 'boolean' },
      backup: { type: 'string' },
    },
  },
  run,
};
