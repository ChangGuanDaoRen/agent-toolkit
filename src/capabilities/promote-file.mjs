// 能力 promote-file：把暂存区里的文件正式交付到 ctx.outputDir，boundary=commit、effect=fs。
// 来源必须真的在 staging 里，目标必须真的在 output 里，两边都按实际路径判。
// commit 不可撤销、也不可重复（重复就是覆盖成品），所以 reversible=false，runner 不会重试它。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { isInside, realResolve } from '../core/paths.mjs';

export async function run(input, ctx) {
  const from = input?.path;
  const name = input?.name ?? (typeof from === 'string' ? path.basename(from) : '');
  const stagingDir = ctx?.stagingDir;
  const outputDir = ctx?.outputDir;

  if (typeof stagingDir !== 'string' || typeof outputDir !== 'string' || typeof from !== 'string' || from === '') {
    throw new Error(`PATH_OUTSIDE_OUTPUT:${from}`);
  }

  // 来源：必须落在暂存区内
  const source = realResolve(from, stagingDir);
  if (!isInside(source, fs.realpathSync.native(stagingDir))) {
    throw new Error(`PATH_OUTSIDE_STAGING:${from}`);
  }

  // 交付落点：项目就是车间目录，成品就该落在项目里。
  //   to 给了 → 落车间里的 to；
  //   没给但车间存在 → 落车间根下的 name；
  //   没有车间（纯 CLI 单跑）→ 落本次成品区 output/<runId>。
  // 三条路都按真实路径判边界，junction 也带不出去。
  const to = typeof input?.to === 'string' && input.to.trim() !== '' ? input.to.trim() : '';
  const workshopDir = ctx?.workshopDir;
  let target;
  let root;
  if (workshopDir !== undefined && workshopDir !== '' && workshopDir !== null) {
    const realWorkshop = fs.realpathSync.native(workshopDir);
    target = realResolve(to === '' ? name : to, realWorkshop);
    if (!isInside(target, realWorkshop)) throw new Error(`PATH_OUTSIDE_WORKSHOP:${to === '' ? name : to}`);
    if (isInside(target, fs.realpathSync.native(stagingDir))) throw new Error(`PATH_INSIDE_STAGING:${to === '' ? name : to}`);
    root = 'workshop';
  } else {
    const realOutput = fs.realpathSync.native(outputDir);
    target = realResolve(name, outputDir);
    if (!isInside(target, realOutput)) throw new Error(`PATH_OUTSIDE_OUTPUT:${name}`);
    root = 'output';
  }

  ctx?.signal?.throwIfAborted?.();

  // to 写成目录是很常见的误用（想把「文件」放进那个目录）。这时 writeFile 会抛 EISDIR，
  // 底层 errno 对调用方没有意义，直接说清「要给完整文件路径」。
  const targetStat = await fsp.stat(target).catch(() => null);
  if (targetStat?.isDirectory()) {
    const err = new Error(`PROMOTE_TO_IS_DIR:${to === '' ? name : to}（to 要给完整文件路径，不是目录）`);
    err.retryable = false;
    throw err;
  }

  let buf;
  try {
    buf = await fsp.readFile(source, { signal: ctx?.signal });
  } catch (cause) {
    if (cause?.name === 'AbortError') throw cause;
    const err = new Error(`READ_FAILED:${from}`);
    err.retryable = false;
    throw err;
  }

  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, buf, { signal: ctx?.signal });

  return {
    path: target,
    root,
    bytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

export const contract = {
  id: 'promote-file',
  boundary: 'commit',
  effect: 'fs',
  reversible: false,
  writes: true,
  inputSchema: {
    type: 'object',
    required: ['path'],
    additionalProperties: false,
    properties: {
      path: { type: 'string', description: '暂存区里的文件（相对 stagingDir 或 staging 内的绝对路径）' },
      name: { type: 'string', description: '交付文件名/相对路径，可带子目录；缺省用源文件名' },
      to: { type: 'string', description: '交付到车间里的哪个位置（相对车间根）；缺省用 name 落在车间根' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['path', 'root', 'bytes', 'sha256'],
    additionalProperties: false,
    properties: {
      path: { type: 'string' },
      root: { type: 'string', enum: ['workshop', 'output'] },
      bytes: { type: 'number', minimum: 0 },
      sha256: { type: 'string' },
    },
  },
  run,
};
