// 能力 restore-path：把回收站里的东西搬回原位。
// boundary=organize（只碰 workshopDir），writes=true，effect=fs，不可重复。
//
// 为什么恢复也做成能力：delete-path 承诺「可恢复」，如果恢复要人手动去 .my-workshop/trash
// 里翻，那条承诺就是空的。这里按清单里的 relativePath 搬回工作区原位置。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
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

async function readManifest(manifestPath) {
  try {
    const text = await fsp.readFile(manifestPath, 'utf8');
    return text.split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

export async function run(input, ctx) {
  const workshopDir = ctx?.workshopDir;
  if (typeof workshopDir !== 'string' || workshopDir === '') {
    const err = new Error('RESTORE_NO_WORKSHOP:没有工作区根；restore-path 只能在工作区里用');
    err.retryable = false;
    throw err;
  }
  const realWorkshop = fs.realpathSync.native(workshopDir);
  const trashRoot = path.join(reservedRootOf(realWorkshop).dir, 'trash');

  const runId = typeof input?.runId === 'string' && input.runId !== '' ? input.runId : '';
  const wantedRelative = typeof input?.relativePath === 'string' && input.relativePath !== '' ? input.relativePath : '';
  const trashPathInput = typeof input?.trashPath === 'string' && input.trashPath !== '' ? input.trashPath : '';
  if (runId === '' && trashPathInput === '') {
    const err = new Error('RESTORE_NO_TARGET:要给 runId（或 trashPath）来定位要恢复的那一条');
    err.retryable = false;
    throw err;
  }

  // 找到对应的回收清单：要么按 runId 指定目录，要么按 trashPath 反推所在目录
  let manifestPath;
  if (trashPathInput !== '') {
    const realTrash = realResolve(trashPathInput, realWorkshop);
    if (!isInside(realTrash, trashRoot)) {
      const err = new Error(`PATH_OUTSIDE_TRASH:${trashPathInput}（只在回收站里找）`);
      err.retryable = false;
      throw err;
    }
    manifestPath = path.join(path.dirname(realTrash), 'manifest.jsonl');
  } else {
    manifestPath = path.join(trashRoot, runId, 'manifest.jsonl');
  }
  const entries = await readManifest(manifestPath);
  if (entries.length === 0) {
    const err = new Error(`RESTORE_NOTHING:${runId || trashPathInput}（回收站里没有这条的清单）`);
    err.retryable = false;
    throw err;
  }

  // 选哪一条：给了 relativePath 就按它匹配，否则取最后一条（最近删的）
  let entry;
  if (wantedRelative !== '') {
    entry = [...entries].reverse().find((item) => item.relativePath === wantedRelative);
    if (!entry) {
      const err = new Error(`RESTORE_NOT_FOUND:${wantedRelative}（清单里没有这个相对路径）`);
      err.retryable = false;
      throw err;
    }
  } else {
    entry = entries[entries.length - 1];
  }

  const source = entry.trashPath;
  if (!isInside(source, trashRoot)) {
    const err = new Error(`RESTORE_BAD_TRASH_PATH:${source}`);
    err.retryable = false;
    throw err;
  }
  const stat = await fsp.stat(source).catch(() => null);
  if (!stat) {
    const err = new Error(`RESTORE_TRASH_MISSING:${entry.relativePath}（回收站里的文件已不在）`);
    err.retryable = false;
    throw err;
  }

  const originalTarget = realResolve(entry.relativePath, realWorkshop);
  if (!isInside(originalTarget, realWorkshop) || inReserved(realWorkshop, originalTarget)) {
    const err = new Error(`RESTORE_BAD_ORIGINAL:${entry.relativePath}`);
    err.retryable = false;
    throw err;
  }

  // 原位置已经有东西：默认不覆盖，改存到 <原名>.restored 让调用方自己决定
  let destination = originalTarget;
  let renamed = false;
  if (await fsp.stat(destination).then(() => true).catch(() => false)) {
    const ext = path.extname(destination);
    const stem = path.basename(destination, ext);
    for (let index = 2; index < 1000; index += 1) {
      const candidate = path.join(path.dirname(destination), `${stem}.restored${index === 2 ? '' : index}${ext}`);
      if (!(await fsp.stat(candidate).then(() => true).catch(() => false))) { destination = candidate; renamed = true; break; }
    }
  }

  ctx?.signal?.throwIfAborted?.();
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  try {
    await fsp.rename(source, destination);
  } catch (cause) {
    if (cause?.code !== 'EXDEV') throw cause;
    await fsp.cp(source, destination, { recursive: true });
    await fsp.rm(source, { recursive: true, force: true });
  }

  return {
    restoredTo: destination,
    originalPath: entry.originalPath,
    relativePath: entry.relativePath,
    type: entry.type,
    bytes: entry.bytes ?? 0,
    renamed,
    fromRunId: entry.runId ?? '',
  };
}

export const contract = {
  id: 'restore-path',
  boundary: 'organize',
  effect: 'fs',
  reversible: true,
  writes: true,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      runId: { type: 'string', description: '当初删除时的运行 id（回收站按它分目录）' },
      relativePath: { type: 'string', description: '要恢复哪一条（删时的相对路径）；不给就恢复该运行最近删的那条' },
      trashPath: { type: 'string', description: '也可以直接给回收站里的落点，由它反推清单' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['restoredTo', 'relativePath', 'type', 'renamed'],
    additionalProperties: false,
    properties: {
      restoredTo: { type: 'string' },
      originalPath: { type: 'string' },
      relativePath: { type: 'string' },
      type: { type: 'string', enum: ['file', 'dir'] },
      bytes: { type: 'number', minimum: 0 },
      renamed: { type: 'boolean' },
      fromRunId: { type: 'string' },
    },
  },
  run,
};
