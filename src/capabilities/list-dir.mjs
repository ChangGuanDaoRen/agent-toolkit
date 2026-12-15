// 能力 list-dir：只负责「发现文件」，不读内容（要内容用 read-file）。
// 为什么要有它：read-file 需要已知路径。工作流里想知道「工作区里有什么」「上次的产物还在不在」
// 「这个目录里有没有同名目标」时，以前只能靠Agent在对话里猜路径，猜错就白跑一次。
//
// 边界：boundary=observe、writes=false、effect=fs。可读根与 read-file 完全一致
// （工作区根 + ctx.readRoots），越界一律拒；junction / symlink 用 realpath 展开后再判。
// 结果必须有上限与分页：目录一大就把上下文撑满，而Agent真正要的是「有什么」而不是全部路径。
import { getEnv } from '../core/env.mjs';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { isInside, realResolve } from '../core/paths.mjs';

// 默认跳过的非业务目录：不显式要求就别进（node_modules 一动几千条）
const DEFAULT_IGNORES = new Set(['.agent-toolkit', '.my-workshop', 'node_modules', '.git', '.svn', '.hg']);
const MAX_ENTRIES = 2000; // 单次扫描的硬上限，防一次 huge 目录把内存与时间拖住
const MIN_LIMIT = 1;
const MAX_LIMIT = 500; // 单页返回上限：再多就不是「看一眼」了
const MAX_DEPTH_CAP = 8;

function readRootsOf(ctx) {
  const workshop = typeof ctx?.workshopDir === 'string' && ctx.workshopDir !== '' ? ctx.workshopDir : null;
  const extra = Array.isArray(ctx?.readRoots)
    ? ctx.readRoots
    : String(getEnv('READ_ROOTS') ?? '').split(/[;,]/).map((item) => item.trim()).filter(Boolean);
  const roots = [];
  for (const item of [workshop, ...extra]) {
    if (!item) continue;
    try { roots.push(fsSync.realpathSync.native(item)); } catch { /* 不存在就不算读根 */ }
  }
  return roots;
}

function typeOf(dirent) {
  if (dirent.isDirectory()) return 'dir';
  if (dirent.isFile()) return 'file';
  if (dirent.isSymbolicLink()) return 'symlink';
  return 'other';
}

/** 递归扫一个目录：返回 { entries, truncated }。符号链接只报不跟（跟进去就可能越界）。
 *  depth 的含义：0 = 只列直接子项；n = 列到底 n 层。中间层的目录也是真实条目，一并列出。
 */
async function scan(dir, options, signal) {
  const out = [];
  let truncated = false;
  const queue = [{ abs: dir, rel: '', depth: 0 }];
  outer: while (queue.length > 0) {
    signal?.throwIfAborted?.();
    const { abs, rel, depth } = queue.shift();
    let dirents;
    try {
      dirents = await fs.readdir(abs, { withFileTypes: true });
    } catch (cause) {
      if (cause?.name === 'AbortError') throw cause;
      continue; // 单个子目录读不动（权限 / 被删）不该让整次发现失败
    }
    // 名称稳定排序：同一目录两次调用结果一致，方便对照
    dirents.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    for (const dirent of dirents) {
      if (out.length >= options.scanCap) { truncated = true; break outer; }
      const kind = typeOf(dirent);
      const childRel = rel === '' ? dirent.name : `${rel}/${dirent.name}`;
      const skipByIgnore = DEFAULT_IGNORES.has(dirent.name) && !options.includeIgnored;
      // 隐藏项（以 . 开头）默认跳过，除非显式要求；
      // .my-workshop 同时属于「非业务目录」，`includeIgnored` 必须能把它放出来。
      const skipHidden = dirent.name.startsWith('.')
        && !options.includeHidden
        && !(DEFAULT_IGNORES.has(dirent.name) && options.includeIgnored);
      if (skipByIgnore || skipHidden) continue;

      const childDepth = depth + 1;
      // 列不列这一条：depth 数的是「往下走几层」，所以 depth=0 也要列直接子项（第 1 层）
      const listThis = childDepth - 1 <= options.depth;
      if (listThis) {
        const kindAllowed = options.types === 'all'
          ? true
          : options.types === 'file' ? kind === 'file'
            : options.types === 'dir' ? kind === 'dir'
              : kind === 'symlink';
        if (kindAllowed) out.push({ rel: childRel, kind, abs: path.join(abs, dirent.name) });
      }
      // 能不能再往下：只在还要更深时继续，且不跟符号链接
      if (kind === 'dir' && childDepth <= options.depth) {
        queue.push({ abs: path.join(abs, dirent.name), rel: childRel, depth: childDepth });
      }
    }
  }
  return { entries: out, truncated };
}

export async function run(input, ctx) {
  ctx?.signal?.throwIfAborted?.();
  const roots = readRootsOf(ctx);
  if (roots.length === 0) {
    const err = new Error('LIST_NO_WORKSHOP（没有工作区根；list-dir 只能在工作区内用，或先设 AGENT_TOOLKIT_READ_ROOTS）');
    err.retryable = false;
    throw err;
  }
  const rawDir = typeof input?.dir === 'string' && input.dir !== '' ? input.dir : '.';
  // 用第一个读根当相对路径基准：工作区根是主要的「工作区」
  const baseDir = roots[0];
  const resolved = realResolve(rawDir, baseDir);
  const allowedRoot = roots.find((root) => isInside(resolved, root));
  if (!allowedRoot) {
    const err = new Error(`PATH_OUTSIDE_WORKSHOP:${rawDir}（list-dir 只能在工作区内；要放宽就设 AGENT_TOOLKIT_READ_ROOTS）`);
    err.retryable = false;
    throw err;
  }
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    const err = new Error(`LIST_DIR_MISSING:${rawDir}`);
    err.retryable = false;
    throw err;
  }
  if (!stat.isDirectory()) {
    const err = new Error(`LIST_NOT_DIR:${rawDir}（这是文件，不是目录）`);
    err.retryable = false;
    throw err;
  }

  const depthAsked = Number(input?.depth);
  const depth = Number.isInteger(depthAsked) && depthAsked >= 0 ? Math.min(MAX_DEPTH_CAP, depthAsked) : 0;
  const types = typeof input?.types === 'string' ? input.types : 'all';
  const limitAsked = Number(input?.limit);
  const limit = Number.isInteger(limitAsked) && limitAsked >= MIN_LIMIT ? Math.min(MAX_LIMIT, limitAsked) : 100;
  const offset = Number.isInteger(input?.offset) && input.offset > 0 ? input.offset : 0;
  const options = {
    depth,
    types,
    scanCap: MAX_ENTRIES,
    includeIgnored: input?.includeIgnored === true,
    includeHidden: input?.includeHidden === true,
  };

  const { entries, truncated } = await scan(resolved, options, ctx?.signal);

  // 名称过滤（同时支持通配符与子串，不引入完整 glob：一个接口够用就别再给第二个）
  const pattern = typeof input?.match === 'string' ? input.match : '';
  const filtered = pattern === ''
    ? entries
    : entries.filter((entry) => {
      // 只对路径最后一段做匹配：Agent问「有没有 report.pdf」，不该被上层目录名干扰
      const name = entry.rel.split('/').at(-1);
      if (pattern.includes('*') || pattern.includes('?')) {
        const regex = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
        return regex.test(name);
      }
      return name.toLowerCase().includes(pattern.toLowerCase());
    });

  const page = filtered.slice(offset, offset + limit);
  // 逐条取大小与修改时间；取不到就填 null，不让一个坏文件拖垮整页
  const items = [];
  for (const entry of page) {
    ctx?.signal?.throwIfAborted?.();
    const item = { path: entry.rel, type: entry.kind };
    try {
      const info = await fs.lstat(entry.abs);
      item.bytes = entry.kind === 'dir' ? null : info.size;
      item.mtime = info.mtime.toISOString();
    } catch {
      item.bytes = null;
      item.mtime = null;
    }
    items.push(item);
  }

  return {
    dir: resolved,
    items,
    returned: items.length,
    total: filtered.length,
    offset,
    limit,
    truncated: truncated || offset + items.length < filtered.length,
    ...(truncated ? { truncateReason: `扫描超过 ${MAX_ENTRIES} 条，只看了前 ${MAX_ENTRIES} 条；收窄 dir、depth 或给 match` } : {}),
    ...(filtered.length > offset + items.length ? { nextOffset: offset + items.length } : {}),
    ignoredDirs: [...DEFAULT_IGNORES],
  };
}

export const contract = {
  id: 'list-dir',
  boundary: 'observe',
  effect: 'fs',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      dir: { type: 'string', description: '要列的目录；相对路径以工作区根为基准，默认 .（工作区根）' },
      depth: { type: 'integer', minimum: 0, maximum: MAX_DEPTH_CAP, description: '往下走几层：0 只列直接子项（默认），1 连下一层一起列，最多 8' },
      types: { type: 'string', enum: ['all', 'file', 'dir', 'symlink'], description: '只要哪一类；默认 all' },
      match: { type: 'string', description: '按文件名过滤：子串，或带 * ? 的通配符（如 *.pdf、report.?xt）' },
      limit: { type: 'integer', minimum: MIN_LIMIT, maximum: MAX_LIMIT, description: `单页最多返回几条，默认 100，上限 ${MAX_LIMIT}` },
      offset: { type: 'integer', minimum: 0, description: '分页起点；上一页给了 nextOffset 就把它传这里' },
      includeIgnored: { type: 'boolean', description: 'true 时连 .agent-toolkit/.my-workshop、node_modules、.git 一起列' },
      includeHidden: { type: 'boolean', description: 'true 时列以 . 开头的文件与目录' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['dir', 'items', 'returned', 'total', 'offset', 'limit', 'truncated'],
    additionalProperties: false,
    properties: {
      dir: { type: 'string' },
      items: {
        type: 'array',
        items: {
          type: 'object',
          required: ['path', 'type'],
          additionalProperties: false,
          properties: {
            path: { type: 'string' },
            type: { type: 'string', enum: ['file', 'dir', 'symlink', 'other'] },
            bytes: { type: ['number', 'null'] },
            mtime: { type: ['string', 'null'] },
          },
        },
      },
      returned: { type: 'number', minimum: 0 },
      total: { type: 'number', minimum: 0 },
      offset: { type: 'number', minimum: 0 },
      limit: { type: 'number', minimum: 1 },
      truncated: { type: 'boolean' },
      truncateReason: { type: 'string' },
      nextOffset: { type: 'number', minimum: 0 },
      ignoredDirs: { type: 'array', items: { type: 'string' } },
    },
  },
  run,
};
