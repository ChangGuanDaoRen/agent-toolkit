// 能力 promote-file：把暂存区里的文件正式交付到 ctx.outputDir，boundary=commit、effect=fs。
// 来源必须真的在 staging 里，目标必须真的在 output 里，两边都按实际路径判。
// commit 不可撤销、也不可重复（重复就是覆盖成品），所以 reversible=false，runner 不会重试它。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { isInside, realResolve } from '../core/paths.mjs';
import {
  withPathLock, renameWithRetry, pendingMarker, sweepStalePlaceholders,
} from '../core/file-lock.mjs';

// 「文件不存在」这一类：只有它们才可以当成「没有同名成品」。
// 其余（EACCES / EPERM / ENOTDIR / EIO / ENOSPC …）都是真错误，必须带着原错误码抛出去——
// 以前一律 catch 成 null，等于把「没有权限看」当成「不存在」，接着就敢往里写。
const NOT_FOUND_CODES = new Set(['ENOENT', 'ENOTDIR']);

async function statOrNull(target) {
  try {
    return await fsp.stat(target);
  } catch (error) {
    if (NOT_FOUND_CODES.has(error?.code)) return null;
    const err = new Error(`PROMOTE_STAT_FAILED:${target}:${error?.code ?? 'stat'} ${error?.message ?? ''}`.trim());
    err.retryable = false;
    err.code = error?.code;
    throw err;
  }
}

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

  // 交付落点：项目就是工作区目录，成品就该落在项目里。
  //   to 给了 → 落工作区里的 to；
  //   没给但工作区存在 → 落工作区根下的 name；
  //   没有工作区（纯 CLI 单跑）→ 落本次成品区 output/<runId>。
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
  const targetStat = await statOrNull(target);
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
    const err = new Error(`READ_FAILED:${from}:${cause?.code ?? 'read'} ${cause?.message ?? ''}`.trim());
    err.retryable = false;
    err.code = cause?.code;
    throw err;
  }

  await fsp.mkdir(path.dirname(target), { recursive: true });

  // 并发保护：同一条目标路径上的交付必须排队，而且必须是**跨进程**的——
  // 每条 run 是独立 detached worker，进程内的队列挡不住另一个 worker。
  // 锁的位置与持有者/过期规则见 core/file-lock.mjs。
  return withPathLock(target, async () => {
    // 交付冲突：默认不覆盖。以前同名交付直接写，用户的工作区成果被默默盖掉。
    //   version（默认）：换成 name-v2、name-v3……，原文件不动
    //   fail：直接报 FILE_EXISTS，让调用方决定
    //   overwrite：先备份旧文件（同目录 .bak-时间戳-盐），再写
    const conflict = typeof input?.overwrite === 'boolean' && input.overwrite === true
      ? 'overwrite'
      : (input?.onConflict === 'fail' ? 'fail' : (input?.onConflict === 'overwrite' ? 'overwrite' : 'version'));
    const existing = await statOrNull(target);
    let finalTarget = target;
    let backup = null;
    let renamed = false;
    let reservedToken = null; // 非空表示我们建了一个占位文件，失败时必须自己收拾

    if (existing) {
      if (conflict === 'fail') {
        const err = new Error(`FILE_EXISTS:${target}（要替换就传 overwrite: true；要留旧文件就换成别的名字）`);
        err.retryable = false;
        throw err;
      }
      if (conflict === 'version') {
        // 版本号必须排他占位：先 stat 再写会让两条交付同时选中同一个 -v2。
        // 用 wx 原子创建；抢不到（EEXIST）就试下一个号。其它错误码一律当错误报，
        // 不能把「没权限建这个文件」当成「这个名字被占了」然后换下一个号一直换到 v999。
        await sweepStalePlaceholders(target);
        const parsed = path.parse(target);
        let reserved = null;
        for (let version = 2; version <= 999; version += 1) {
          const candidate = path.join(parsed.dir, `${parsed.name}-v${version}${parsed.ext}`);
          let handle = null;
          try {
            handle = await fsp.open(candidate, 'wx');
          } catch (error) {
            if (error?.code === 'EEXIST') continue; // 这个名字有人用了，换下一个
            const err = new Error(`PROMOTE_RESERVE_FAILED:${candidate}:${error?.code ?? 'open'} ${error?.message ?? ''}`.trim());
            err.retryable = false;
            err.code = error?.code;
            throw err;
          }
          reservedToken = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
          try {
            // 先写一个「我在写」的标记：进程若在写成品前被杀，留下的是可识别的待完成占位，
            // 而不是一个看起来正常、其实是空文件的成品。
            await handle.writeFile(pendingMarker(reservedToken, { target, requested: target }), 'utf8');
          } finally {
            await handle.close().catch(() => {});
          }
          reserved = candidate;
          break;
        }
        if (!reserved) {
          reservedToken = null;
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
        try {
          await fsp.copyFile(target, backup, fs.constants.COPYFILE_EXCL);
        } catch (error) {
          const err = new Error(`PROMOTE_BACKUP_FAILED:${backup}:${error?.code ?? 'copy'} ${error?.message ?? ''}`.trim());
          err.retryable = false;
          err.code = error?.code;
          throw err;
        }
      }
    }

    // 最终写入：同目录临时文件 + rename。中途崩溃 / 取消时目标文件原样不动，
    // 不会留下半截成品（Windows 的 rename 对已存在目标同样是替换语义）。
    const temp = path.join(
      path.dirname(finalTarget),
      `.${path.basename(finalTarget)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
    );
    let committed = false;
    try {
      await fsp.writeFile(temp, buf, { signal: ctx?.signal });
      await renameWithRetry(temp, finalTarget);
      committed = true;
    } catch (cause) {
      await fsp.rm(temp, { force: true }).catch(() => {});
      // 自己建的版本占位要收拾掉：留着就是一个 0 字节、看不出所以然的「成品」。
      // 只删自己建的那个名字，且只在还没成功 rename 的情况下删。
      if (reservedToken && !committed) {
        await removeOwnPlaceholder(finalTarget, reservedToken);
      }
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
  }, {
    owner: { runId: ctx?.runId, tool: 'promote-file' },
    ...(Number.isFinite(ctx?.lockTimeoutMs) ? { timeoutMs: ctx.lockTimeoutMs } : {}),
  });
}

/** 只删「内容还是我写的那个占位标记」的文件；别的进程已经写进真内容就不碰。 */
async function removeOwnPlaceholder(file, token) {
  try {
    const text = await fsp.readFile(file, 'utf8');
    const meta = JSON.parse(text);
    if (meta?.myWorkshopPending !== true || meta?.token !== token) return;
    await fsp.rm(file, { force: true });
  } catch {
    // 读不到 / 已经不是 JSON：说明它被替换或已删除，这里什么都不做
  }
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
      to: { type: 'string', description: '交付到工作区里的哪个位置（相对工作区根）；缺省用 name 落在工作区根' },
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
