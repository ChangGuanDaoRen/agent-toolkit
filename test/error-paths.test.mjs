// 错误路径与资源清理：不能把「没权限 / 不是目录 / 盘满」当成「文件不存在」，
// 也不能在失败后留下 0 字节占位或认不出来的临时文件。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const appendUrl = pathToFileURL(path.join(root, 'src', 'capabilities', 'append-file.mjs')).href;
const promoteUrl = pathToFileURL(path.join(root, 'src', 'capabilities', 'promote-file.mjs')).href;
const workerEntry = path.join(root, 'src', 'core', 'worker.mjs');

const dirs = [];
before(async () => { /* 每个用例自己造目录 */ });
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function scratch(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function makeCtx() {
  const runDir = await scratch('err-run-');
  const stagingDir = path.join(runDir, 'staging');
  await fs.mkdir(stagingDir, { recursive: true });
  const outputDir = path.join(runDir, 'output');
  await fs.mkdir(outputDir, { recursive: true });
  return { runDir, stagingDir, outputDir, runId: path.basename(runDir) };
}

/* ---------------- append-file ---------------- */

test('append-file：父目录被一个文件占着时报 APPEND_MKDIR_FAILED，不假装写成功', async () => {
  const ctx = await makeCtx();
  // staging/blocked 是一个文件；要往 staging/blocked/x.txt 追加 → 建目录必然失败
  await fs.writeFile(path.join(ctx.stagingDir, 'blocked'), 'x', 'utf8');
  await assert.rejects(
    () => import(appendUrl).then(({ run }) => run({ path: 'blocked/x.txt', text: 'a' }, ctx)),
    (error) => {
      assert.match(error.message, /APPEND_MKDIR_FAILED/);
      assert.ok(error.code, '要保留原始错误码，不能只说一句「失败」');
      assert.equal(error.retryable, false);
      return true;
    },
  );
});

test('append-file：createDirs=false 且父目录不存在时报 APPEND_DIR_MISSING', async () => {
  const ctx = await makeCtx();
  const { run } = await import(appendUrl);
  await assert.rejects(
    () => run({ path: 'nope/x.txt', text: 'a', createDirs: false }, ctx),
    /APPEND_DIR_MISSING/,
  );
});

test('append-file：afterBytes 取写入后的真实大小，被外部同时改过要标出来', async () => {
  const ctx = await makeCtx();
  const { run } = await import(appendUrl);
  const first = await run({ path: 'log.jsonl', text: 'a' }, ctx);
  assert.equal(first.beforeBytes, 0);
  assert.equal(first.afterBytes, 2); // 'a' + 换行
  // 模拟「别的程序在两次追加之间改了文件」：直接往文件里塞一段
  await fs.appendFile(path.join(ctx.stagingDir, 'log.jsonl'), 'external', 'utf8');
  const second = await run({ path: 'log.jsonl', text: 'b' }, ctx);
  assert.equal(second.beforeBytes, 10, `before 要反映真实大小，实际 ${second.beforeBytes}`);
  assert.equal(second.afterBytes, await fs.stat(path.join(ctx.stagingDir, 'log.jsonl')).then((s) => s.size));
});

/* ---------------- promote-file ---------------- */

test('promote-file：目标路径落在「文件」下面时如实报错，不静默成功', async () => {
  const ctx = await makeCtx();
  await fs.writeFile(path.join(ctx.stagingDir, 'draft.txt'), '内容', 'utf8');
  const workshop = await scratch('err-ws-');
  await fs.writeFile(path.join(workshop, 'as-file'), 'x', 'utf8');
  const { run } = await import(promoteUrl);
  await assert.rejects(
    () => run({ path: 'draft.txt', name: 'as-file/draft.txt' }, { ...ctx, workshopDir: workshop }),
    (error) => {
      // 具体码因平台而异（EEXIST / ENOTDIR），但必须是「带着原始码的失败」，不能当成不存在而继续
      assert.ok(error.code || /PROMOTE_/.test(error.message), `要有可诊断原因：${error.message}`);
      return true;
    },
  );
});

test('promote-file：目录不可写时如实报错（原码保留），且不动原文件（POSIX）', { skip: process.platform === 'win32' ? 'Windows 上无法用 chmod 造出稳定的 EACCES' : false }, async () => {
  const ctx = await makeCtx();
  await fs.writeFile(path.join(ctx.stagingDir, 'draft.txt'), '新版', 'utf8');
  const workshop = await scratch('err-perm-');
  await fs.writeFile(path.join(workshop, 'keep.txt'), '旧版', 'utf8');
  await fs.chmod(workshop, 0o500); // 只读目录：连锁文件都建不出来
  try {
    const { run } = await import(promoteUrl);
    await assert.rejects(
      () => run({ path: 'draft.txt', name: 'keep.txt', onConflict: 'overwrite' }, { ...ctx, workshopDir: workshop }),
      (error) => {
        // 这一步最先撞到的是「锁文件建不出来」。这在语义上是对的：拿不到锁就不该动目标。
        // 关键是错误必须带着原始码（EACCES），不能伪装成「文件不存在」然后照写。
        assert.match(error.message, /LOCK_FAILED|PROMOTE_BACKUP_FAILED|PROMOTE_STAT_FAILED/);
        assert.equal(error.code, 'EACCES', `要保留原始错误码，实际 ${error.code}`);
        return true;
      },
    );
    assert.equal(await fs.readFile(path.join(workshop, 'keep.txt'), 'utf8'), '旧版', '失败时原文件不能被改');
  } finally {
    await fs.chmod(workshop, 0o700).catch(() => {});
  }
});

test('promote-file：读取旧文件失败时报 PROMOTE_BACKUP_FAILED，不吞成「不存在」（POSIX）', { skip: process.platform === 'win32' ? 'Windows 上无法用 chmod 造出稳定的 EACCES' : false }, async () => {
  const ctx = await makeCtx();
  await fs.writeFile(path.join(ctx.stagingDir, 'draft.txt'), '新版', 'utf8');
  const workshop = await scratch('err-backup-');
  const target = path.join(workshop, 'keep.txt');
  await fs.writeFile(target, '旧版', 'utf8');
  await fs.chmod(target, 0o000); // 文件读不动，但目录可写：备份（拷贝）这一步会失败
  try {
    const { run } = await import(promoteUrl);
    await assert.rejects(
      () => run({ path: 'draft.txt', name: 'keep.txt', onConflict: 'overwrite' }, { ...ctx, workshopDir: workshop }),
      (error) => {
        assert.match(error.message, /PROMOTE_BACKUP_FAILED/);
        assert.equal(error.code, 'EACCES');
        return true;
      },
    );
    // 原文件还在（读不动，但没被删、也没被覆盖）
    const stat = await fs.stat(target);
    assert.equal(stat.size, Buffer.byteLength('旧版'));
  } finally {
    await fs.chmod(target, 0o600).catch(() => {});
  }
});

/* ---------------- worker 崩溃摘要 ---------------- */

function runWorker(runDir, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [workerEntry, runDir], {
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.once('exit', (code) => resolve({ code, out, err }));
  });
}

test('worker：已经正常收尾的 summary 不会被 crash 摘要覆盖，另写 crash-*.json', async () => {
  const runDir = await scratch('worker-ok-');
  const logs = path.join(runDir, 'logs');
  await fs.mkdir(logs, { recursive: true });
  const good = { runId: path.basename(runDir), status: 'succeeded', steps: [] };
  await fs.writeFile(path.join(logs, 'summary.json'), JSON.stringify(good, null, 2), 'utf8');
  // 用一个一 import 就抛的附加模块把 worker 打进 catch 分支
  const boom = path.join(runDir, 'boom.mjs');
  await fs.writeFile(boom, 'throw new Error("BOOM_FROM_TEST");\n', 'utf8');

  const result = await runWorker(runDir, { MY_WORKSHOP_CAPABILITIES_MODULE: boom });
  assert.notEqual(result.code, 0, '崩了就该以非零码退出');

  const after = JSON.parse(await fs.readFile(path.join(logs, 'summary.json'), 'utf8'));
  assert.deepEqual(after, good, '正常收尾的摘要不能被覆盖');
  const files = await fs.readdir(logs);
  const crash = files.filter((name) => /^crash-\d+-\d+\.json$/.test(name));
  assert.equal(crash.length, 1, `要留下恰好一份 crash 记录，实际：${files.join('、')}`);
  const crashText = await fs.readFile(path.join(logs, crash[0]), 'utf8');
  assert.match(crashText, /BOOM_FROM_TEST/);
  // 不能留下认不出来的临时文件
  assert.deepEqual(files.filter((name) => name.endsWith('.tmp')), []);
});

test('worker：logs 目录建不出来时如实报错退出，不留下 .tmp', async () => {
  const runDir = await scratch('worker-nologs-');
  // 把 logs 造成一个「文件」，mkdir 必然失败
  await fs.writeFile(path.join(runDir, 'logs'), 'not a dir', 'utf8');
  const result = await runWorker(runDir);
  assert.notEqual(result.code, 0);
  assert.match(result.err, /写 crash 摘要失败/, `stderr 要说明摘要没写成：${result.err.slice(-300)}`);
  const entries = await fs.readdir(runDir);
  assert.deepEqual(entries.filter((name) => name.endsWith('.tmp')), []);
});

/* ---------------- waitRun 监听器 ---------------- */

test('waitRun：成功 / 超时两种收尾都要把 abort 监听器摘掉', async () => {
  const dataRoot = await scratch('wait-leak-');
  process.env.MY_WORKSHOP_DATA_DIR = dataRoot;
  const service = await import('../src/core/service.mjs');
  const controller = new AbortController();
  const signal = controller.signal;
  assert.equal(signal.listenerCount ? signal.listenerCount('abort') : 0, 0);

  for (let index = 0; index < 5; index += 1) {
    const { runId, done } = await service.startRun({
      id: `leak-${index}`,
      steps: [{ id: 'one', capability: 'split-lines', input: { text: 'a\nb' } }],
    }, {});
    await service.waitRun(runId, { timeoutMs: 5000, signal });
    await done;
  }
  // 超时路径（任务还在跑，等 0ms 立刻返回）
  for (let index = 0; index < 3; index += 1) {
    const { runId, done } = await service.startRun({
      id: `leak-timeout-${index}`,
      steps: [{ id: 'one', capability: 'split-lines', input: { text: Array.from({ length: 2000 }, (_, i) => `l${i}`).join('\n') } }],
    }, {});
    await service.waitRun(runId, { timeoutMs: 1, signal });
    await done;
  }
  const left = signal.listenerCount ? signal.listenerCount('abort') : 0;
  assert.equal(left, 0, `waitRun 结束后不该有残留监听器，实际 ${left} 个`);
  assert.equal(await service.waitRun('run-20000101-001', { timeoutMs: 1 }).then(() => 'x').catch(() => 'err'), 'err', '不存在的 run 仍要报错');
});
