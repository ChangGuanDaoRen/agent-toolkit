// 跨进程并发交付：真起两个 worker 进程，各自跑 promote-file，验证
// 「同名不撞车」「overwrite 不静默丢更新」「锁持有者死掉能恢复」「拿着锁不放会如实超时」。
//
// 为什么要真进程：每条 run 是独立 detached worker，进程内的 Map 队列挡不住另一个进程；
// 只用单进程测试等于没测这条路径。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const promoteUrl = pathToFileURL(path.join(root, 'src', 'capabilities', 'promote-file.mjs')).href;

let workspace;
const dirs = [];

before(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'xlock-ws-'));
});

after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  await fs.rm(workspace, { recursive: true, force: true }).catch(() => {});
});

/** 每个「worker」一个自己的 run 目录（staging 各自独立，交付目标共享车间）。 */
async function makeStaging(content) {
  const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xlock-run-'));
  dirs.push(runDir);
  const stagingDir = path.join(runDir, 'staging');
  await fs.mkdir(stagingDir, { recursive: true });
  await fs.writeFile(path.join(stagingDir, 'draft.txt'), content, 'utf8');
  return { runId: path.basename(runDir), runDir, stagingDir };
}

/** 起一个独立进程跑 promote-file，返回它的结果或错误。 */
function promoteInChild(env, input) {
  const script = `
import { run } from ${JSON.stringify(promoteUrl)};
const ctx = {
  stagingDir: process.env.STAGING,
  outputDir: process.env.OUTPUT,
  workshopDir: process.env.WORKSHOP,
  runId: process.env.RUN_ID,
};
try {
  const out = await run(${JSON.stringify(input)}, ctx);
  process.stdout.write(JSON.stringify({ ok: true, out }) + '\\n');
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? null, message: String(error?.message ?? error) }) + '\\n');
}
`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.once('exit', () => {
      const line = out.split('\n').find((item) => item.trim() !== '');
      if (!line) {
        resolve({ ok: false, code: 'NO_OUTPUT', message: err.slice(-500) });
        return;
      }
      try { resolve(JSON.parse(line)); } catch { resolve({ ok: false, code: 'BAD_OUTPUT', message: line }); }
    });
  });
}

function envFor(staging) {
  return {
    STAGING: staging.stagingDir,
    OUTPUT: path.join(staging.runDir, 'output'),
    WORKSHOP: workspace,
    RUN_ID: staging.runId,
  };
}

test('两个独立进程同时交付同名文件：各自拿到不同路径，内容互不覆盖', async () => {
  const first = await makeStaging('第一条的内容');
  const second = await makeStaging('第二条的内容');
  const results = await Promise.all([
    promoteInChild(envFor(first), { path: 'draft.txt', name: 'same.txt' }),
    promoteInChild(envFor(second), { path: 'draft.txt', name: 'same.txt' }),
  ]);
  for (const result of results) assert.equal(result.ok, true, JSON.stringify(result));
  const paths = results.map((result) => result.out.path);
  assert.equal(new Set(paths).size, 2, `两条交付不能撞到同一个路径：${paths.join('、')}`);
  const contents = await Promise.all(paths.map((file) => fs.readFile(file, 'utf8')));
  assert.deepEqual(contents.sort(), ['第一条的内容', '第二条的内容'].sort());
});

test('两个独立进程同时 overwrite：不静默丢更新（每一版都留在备份或成品里）', async () => {
  // 先放一个初始版本，让每条 overwrite 都有东西可备
  const seed = await makeStaging('V0-初始');
  const seeded = await promoteInChild(envFor(seed), { path: 'draft.txt', name: 'target.txt' });
  assert.equal(seeded.ok, true, JSON.stringify(seeded));

  const writers = [];
  for (let index = 1; index <= 4; index += 1) {
    const staging = await makeStaging(`W${index}-内容`);
    writers.push(promoteInChild(envFor(staging), { path: 'draft.txt', name: 'target.txt', onConflict: 'overwrite' }));
  }
  const results = await Promise.all(writers);
  for (const result of results) assert.equal(result.ok, true, JSON.stringify(result));

  // 每条都真的落了盘：4 条 → 4 个互不相同的备份路径
  const backups = results.map((result) => result.out.backup);
  assert.equal(new Set(backups).size, 4, `备份名必须唯一：${backups.join('、')}`);

  // 无静默丢失：初始版本 + 4 个新版本的文本，应全部出现在「备份 ∪ 最终成品」里
  const seen = new Set();
  for (const backup of backups) seen.add(await fs.readFile(backup, 'utf8'));
  const finalContent = await fs.readFile(path.join(workspace, 'target.txt'), 'utf8');
  seen.add(finalContent);
  for (const expected of ['V0-初始', 'W1-内容', 'W2-内容', 'W3-内容', 'W4-内容']) {
    assert.ok(seen.has(expected), `${expected} 既不在备份里也不是成品，说明被静默覆盖了（现有：${[...seen].join('|')}）`);
  }
});

test('锁持有者进程已死：下一次交付把过期锁让开并成功', async () => {
  const staging = await makeStaging('死了的锁之后');
  const target = path.join(workspace, 'orphan.txt');
  const lockFile = path.join(workspace, '.orphan.txt.lock');
  // 造一把「同机、pid 已经不在」的锁
  await fs.writeFile(lockFile, JSON.stringify({
    pid: 999_999, host: os.hostname(), token: 'dead-holder', at: Date.now() - 5000, tool: 'promote-file',
  }), 'utf8');
  const result = await promoteInChild(envFor(staging), { path: 'draft.txt', name: 'orphan.txt' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(await fs.readFile(target, 'utf8'), '死了的锁之后');
  // 锁应该已经被释放，不留残留
  assert.equal(await fs.stat(lockFile).then(() => true).catch(() => false), false);
});

test('锁被活着的进程持有：有界等待后如实报 LOCK_TIMEOUT，带持有者信息', async () => {
  const staging = await makeStaging('拿不到锁');
  const target = path.join(workspace, 'busy.txt');
  const lockFile = path.join(workspace, '.busy.txt.lock');
  // 本进程还活着，同机 pid 存活 → 不是过期锁
  await fs.writeFile(lockFile, JSON.stringify({
    pid: process.pid, host: os.hostname(), token: 'alive-holder', at: Date.now(), runId: 'run-20261214-999', tool: 'promote-file',
  }), 'utf8');
  const started = Date.now();
  const result = await promoteInChild({ ...envFor(staging), MY_WORKSHOP_LOCK_TIMEOUT_MS: '400' }, { path: 'draft.txt', name: 'busy.txt' });
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.match(result.message, /LOCK_TIMEOUT/);
  assert.match(result.message, /pid=\d+/);
  assert.match(result.message, /run-20261214-999/);
  assert.ok(elapsed < 8000, `有界等待不该拖太久，实际 ${elapsed}ms`);
  // 拿不到锁就绝不能动目标文件
  assert.equal(await fs.stat(target).then(() => true).catch(() => false), false);
  await fs.rm(lockFile, { force: true });
});

test('过期的版本占位会被清掉，不会留下 0 字节「成品」', async () => {
  const staging = await makeStaging('新一版');
  const target = path.join(workspace, 'report.txt');
  await fs.writeFile(target, '旧版', 'utf8');
  // 造一个「上一个进程在预留版本号时被杀掉」留下的占位（内容是标记、时间很久以前）
  const stale = path.join(workspace, 'report-v2.txt');
  await fs.writeFile(stale, JSON.stringify({ myWorkshopPending: true, token: 'dead', at: Date.now() - 60 * 60 * 1000 }), 'utf8');

  const result = await promoteInChild(envFor(staging), { path: 'draft.txt', name: 'report.txt' });
  assert.equal(result.ok, true, JSON.stringify(result));
  // 过期占位被认出来并清掉，v2 这个名字被重新用上（而不是留下 0 字节文件、跳到 v3）
  // 路径可能因 realpath 归一化而大小写不同，按文件名比
  assert.equal(path.basename(result.out.path), path.basename(stale));
  assert.equal(await fs.readFile(stale, 'utf8'), '新一版');
});

test('同名但内容是真实成品的 v2：绝不被当成占位清掉', async () => {
  const staging = await makeStaging('再一版');
  await fs.writeFile(path.join(workspace, 'keep.txt'), '旧版', 'utf8');
  const realV2 = path.join(workspace, 'keep-v2.txt');
  await fs.writeFile(realV2, '这是上一轮真正交付的内容', 'utf8');

  const result = await promoteInChild(envFor(staging), { path: 'draft.txt', name: 'keep.txt' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(await fs.readFile(realV2, 'utf8'), '这是上一轮真正交付的内容', '真实成品不能被清理逻辑吃掉');
  assert.notEqual(result.out.path, realV2);
});

/* ---------------- 完整 run 级并发（真 worker 进程） ---------------- */

const serviceUrl = pathToFileURL(path.join(root, 'src', 'core', 'service.mjs')).href;
const lockUrl = pathToFileURL(path.join(root, 'src', 'core', 'file-lock.mjs')).href;

/** 起一个独立进程，用真实 service.startRun 跑一条「写暂存 → 交付」的工序。 */
function runProgramInChild({ programId, content, name, onConflict }) {
  const program = {
    id: programId,
    steps: [
      { id: 'write', capability: 'write-file', input: { path: 'out.txt', base64: '$input.payload' } },
      { id: 'deliver', capability: 'promote-file', input: { path: '$steps.write.output.path', name: 'NAME_PLACEHOLDER' } },
    ],
  };
  const deliverInput = program.steps[1].input;
  deliverInput.name = name;
  if (onConflict) deliverInput.onConflict = onConflict;

  const childScript = [
    `import * as service from ${JSON.stringify(serviceUrl)};`,
    `const program = JSON.parse(process.env.PROGRAM);`,
    `const input = { payload: process.env.PAYLOAD };`,
    'try {',
    '  const { runId, done } = await service.startRun(program, input);',
    '  const summary = await done;',
    '  const step = summary.steps[1];',
    `  process.stdout.write(JSON.stringify({ status: summary.status, output: step?.output ?? null, error: step?.error ?? null, runId }) + String.fromCharCode(10));`,
    '} catch (error) {',
    `  process.stdout.write(JSON.stringify({ status: 'threw', error: String(error?.message ?? error) }) + String.fromCharCode(10));`,
    '}',
  ].join('\n');

  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      env: {
        ...process.env,
        MY_WORKSHOP_WORKSHOP_DIR: workspace,
        MY_WORKSHOP_DATA_DIR: path.join(workspace, '.my-workshop'),
        PROGRAM: JSON.stringify(program),
        PAYLOAD: Buffer.from(content, 'utf8').toString('base64'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.once('exit', () => {
      const line = out.split('\n').find((item) => item.trim() !== '');
      if (!line) { resolve({ status: 'no-output', error: err.slice(-500) }); return; }
      try { resolve(JSON.parse(line)); } catch { resolve({ status: 'bad-output', error: line }); }
    });
  });
}

test('两条完整 run（各自独立 worker）同时交付同名文件：都能成功且不互相覆盖', async () => {
  const results = await Promise.all([
    runProgramInChild({ programId: 'par-run-a', content: 'RUN-A-内容', name: 'par.txt' }),
    runProgramInChild({ programId: 'par-run-b', content: 'RUN-B-内容', name: 'par.txt' }),
  ]);
  for (const result of results) {
    assert.equal(result.status, 'succeeded', JSON.stringify(result));
    assert.ok(result.output?.path, '要拿到交付回执');
  }
  const paths = results.map((result) => result.output.path);
  assert.equal(new Set(paths).size, 2, `两条 run 不能交到同一个路径：${paths.join('、')}`);
  const contents = await Promise.all(paths.map((file) => fs.readFile(file, 'utf8')));
  assert.deepEqual(contents.sort(), ['RUN-A-内容', 'RUN-B-内容'].sort());
});

test('持锁进程被强杀：目标文件保持原样，下一次交付能把死锁让开', async () => {
  const target = path.join(workspace, 'survive.txt');
  await fs.writeFile(target, '原始内容', 'utf8');
  const holderScript = [
    `import { withPathLock } from ${JSON.stringify(lockUrl)};`,
    `import fs from 'node:fs/promises';`,
    'await withPathLock(process.env.TARGET, async () => {',
    `  await fs.writeFile(process.env.TARGET + '.parts', 'half-written', 'utf8');`,
    `  process.stdout.write('locked' + String.fromCharCode(10));`,
    '  await new Promise(() => {});',
    `}, { owner: { runId: 'killed-holder', tool: 'promote-file' } });`,
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', holderScript], {
    // 注意：node -e 时 process.argv[1] 就是第一个额外参数，很容易错位；用环境变量传更稳
    env: { ...process.env, TARGET: target },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('持锁进程没能在 5 秒内就位')), 5000);
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('locked')) { clearTimeout(timer); resolve(); }
    });
  });
  const lockFile = path.join(workspace, '.survive.txt.lock');
  assert.equal(await fs.stat(lockFile).then(() => true).catch(() => false), true, '持锁期间应该有锁文件');
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));

  // 被杀之后：目标文件必须原样（没被半截写入污染）
  assert.equal(await fs.readFile(target, 'utf8'), '原始内容');
  // 锁文件还在（SIGKILL 的已知代价），但下一次交付要能把死锁让开并写成功
  const staging = await makeStaging('恢复后写入');
  const result = await promoteInChild(envFor(staging), { path: 'draft.txt', name: 'survive.txt', onConflict: 'overwrite' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(await fs.readFile(target, 'utf8'), '恢复后写入');
});
