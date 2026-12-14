// 能力 promote-file：把暂存区里的文件正式交付到 ctx.outputDir，boundary=commit、effect=fs。
// 来源必须真的在 staging 里，目标必须真的在 output 里，两边都按实际路径判。
// commit 不可撤销、也不可重复（重复就是覆盖成品），所以 reversible=false，runner 不会重试它。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { isInside, realResolve } from '../core/paths.mjs';
import { withFileLock, renameWithRetry } from '../core/file-lock.mjs';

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

  // 并发保护：同一条目标路径上的交付必须排队。
  // 为什么：两条并发交付同一个名字时，Windows 上第二个 rename 会抛 EPERM（文件正被替换），
  // 而且「先 stat 再决定版本号」会双双选中同一个 -v2。锁的键用目标真实路径，
  // 不同目标互不阻塞。
  return withFileLock(target, async () => {
    // 交付冲突：默认不覆盖。以前同名交付直接写，用户的工作区成果被默默盖掉。
    //   version（默认）：换成 name-v2、name-v3……，原文件不动
    //   fail：直接报 FILE_EXISTS，让调用方决定
    //   overwrite：先备份旧文件（同目录 .bak-时间戳），再写
    const conflict = typeof input?.overwrite === 'boolean' && input.overwrite === true
      ? 'overwrite'
      : (input?.onConflict === 'fail' ? 'fail' : (input?.onConflict === 'overwrite' ? 'overwrite' : 'version'));
    const existing = await fsp.stat(target).catch(() => null);
    let finalTarget = target;
    let backup = null;
    let renamed = false;
    if (existing) {
      if (conflict === 'fail') {
        const err = new Error(`FILE_EXISTS:${target}（要替换就传 overwrite: true；要留旧文件就换成别的名字）`);
        err.retryable = false;
        throw err;
      }
      if (conflict === 'version') {
        // 版本号必须排他占位：先 stat 再写会让两条并发交付同时选中同一个 -v2，互相覆盖。
        // 用 open(candidate, 'wx') 原子创建当占位，抢不到就试下一个号。
        const parsed = path.parse(target);
        let reserved = null;
        for (let version = 2; version <= 999; version += 1) {
          const candidate = path.join(parsed.dir, `${parsed.name}-v${version}${parsed.ext}`);
          const handle = await fsp.open(candidate, 'wx').catch(() => null);
          if (!handle) continue;
          await handle.close();
          reserved = candidate;
          break;
        }
        if (!reserved) {
          const err = new Error(`FILE_EXISTS:${target}（同名版本已到 v999，请给一个明确的 to）`);
          err.retryable = false;
          throw err;
        }
        finalTarget = reserved;
        renamed = true;
      } else {
        // 备份名要真正唯一：时间戳只到秒，两条同秒覆盖会撞同一个备份名，旧成果就被后一条盖掉了。
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const salt = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
        backup = path.join(path.dirname(target), `.${path.basename(target)}.bak-${stamp}-${salt}`);
        await fsp.copyFile(target, backup, fs.constants.COPYFILE_EXCL);
      }
    }

    // 最终写入：同目录临时文件 + rename。中途崩溃 / 取消时目标文件原样不动，
    // 不会留下半截成品（Windows 的 rename 对已存在目标同样是替换语义）。
    const temp = path.join(
      path.dirname(finalTarget),
      `.${path.basename(finalTarget)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
    );
    try {
      await fsp.writeFile(temp, buf, { signal: ctx?.signal });
      await renameWithRetry(temp, finalTarget);
    } catch (cause) {
      await fsp.rm(temp, { force: true }).catch(() => {});
      throw cause;
    }

  return {
    path: finalTarget,
    root,
    bytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    ...(renamed ? { renamed: true, requestedPath: target } : {}),
    ...(backup ? { backup } : {}),
  };
  });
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
      onConflict: { type: 'string', enum: ['version', 'fail', 'overwrite'], description: '同名文件怎么办：version（默认，换 name-v2）| fail（报 FILE_EXISTS）| overwrite（先备份再覆盖）' },
      overwrite: { type: 'boolean', description: '等价 onConflict=overwrite：先备份旧文件再覆盖' },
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
      renamed: { type: 'boolean', description: '同名冲突时改成了带版本号的名字' },
      requestedPath: { type: 'string', description: '原本要交付到的路径（renamed 时给出）' },
      backup: { type: 'string', description: '覆盖旧文件前的备份路径' },
    },
  },
  run,
};
