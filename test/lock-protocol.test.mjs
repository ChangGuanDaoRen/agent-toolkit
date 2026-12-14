// 跨进程锁协议：门闩串行化、按 pid 判活（不按时间）、只删自己的锁、可疑锁一律不删。
//
// 这里所有「谁进了临界区」的判断都基于子进程写进共享日志的真实进入/退出事件，
// 不靠人为 sleep 碰运气：只要有重叠，就一定被捉到。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const lockUrl = pathToFileURL(path.join(root, 'src', 'core', 'file-lock.mjs')).href;
const { withPathLock, lockPathFor, __test } = await import(lockUrl);

let workspace;
const dirs = [];

before(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'lockproto-'));
});

after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  await fs.rm(workspace, { recursive: true, force: true }).catch(() => {});
});

async function scratch(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const gateFor = (lockFile) => `${lockFile}.gate`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function writeLock(file, meta) {
  await fs.writeFile(file, JSON.stringify(meta), 'utf8');
}

/** 起一个子进程：拿锁 → 记 ENTER → 停一会 → 记 EXIT → 放锁。 */
function holderChild({ target, log, timeoutMs = 8000, holdMs = 120 }) {
  const script = `
import fs from 'node:fs/promises';
import { withPathLock } from ${JSON.stringify(lockUrl)};
const target = process.env.TARGET;
const log = process.env.LOG;
const holdMs = Number(process.env.HOLD);
const mark = (text) => fs.appendFile(log, text + String.fromCharCode(10), 'utf8');
try {
  await withPathLock(target, async () => {
    await mark('ENTER ' + process.pid + ' ' + Date.now());
    await new Promise((r) => setTimeout(r, holdMs));
    await mark('EXIT ' + process.pid + ' ' + Date.now());
  }, { timeoutMs: Number(process.env.TIMEOUT), owner: { tool: 'lock-test' } });
  process.exit(0);
} catch (error) {
  await mark('FAIL ' + process.pid + ' ' + String(error.message).split(String.fromCharCode(10))[0]);
  process.exit(3);
}
`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TARGET: target, LOG: log, TIMEOUT: String(timeoutMs), HOLD: String(holdMs) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  return new Promise((resolve) => child.once('exit', (code) => resolve({ code, out, err })));
}

/** 解析共享日志，检查临界区是否真的没有重叠。 */
async function assertNoOverlap(log) {
  const text = await fs.readFile(log, 'utf8').catch(() => '');
  const lines = text.split('\n').filter(Boolean);
  const events = lines.map((line) => {
    const [kind, pid, at] = line.split(' ');
    return { kind, pid, at: Number(at) };
  }).filter((item) => item.kind === 'ENTER' || item.kind === 'EXIT')
    .sort((a, b) => a.at - b.at || (a.kind === 'EXIT' ? -1 : 1));
  const inside = new Set();
  for (const event of events) {
    if (event.kind === 'ENTER') {
      assert.equal(inside.size, 0, `临界区重叠：pid=${event.pid} 进入时，${[...inside].join('、')} 还在里面`);
      inside.add(event.pid);
    } else {
      inside.delete(event.pid);
    }
  }
  assert.equal(inside.size, 0, '有进程没记退出');
  return events.filter((item) => item.kind === 'ENTER').length;
}

test('多个进程同时回收同一把死锁：最终只有一个进临界区，其余串行跟上', async () => {
  const target = path.join(workspace, 'dead-reclaim.txt');
  const log = path.join(workspace, 'dead-reclaim.log');
  const lockFile = lockPathFor(target);
  // 一把「同机 pid 已死」的锁
  await writeLock(lockFile, { v: 2, pid: 999_999, host: os.hostname(), token: 'dead-token', at: Date.now() - 60_000, tool: 'promote-file' });

  const results = await Promise.all(Array.from({ length: 4 }, () => holderChild({ target, log })));
  for (const result of results) assert.equal(result.code, 0, `子进程失败：${result.err || result.out}`);
  const entered = await assertNoOverlap(log);
  assert.equal(entered, 4, '四个进程都应进入过临界区');
  // 收尾：锁与门闩都不留
  assert.equal(await fs.stat(lockFile).then(() => true).catch(() => false), false);
  assert.equal(await fs.stat(gateFor(lockFile)).then(() => true).catch(() => false), false);
});

test('先拿到新锁的进程不会被后来的等待者移走（ABA 回归）', async () => {
  const target = path.join(workspace, 'aba.txt');
  const log = path.join(workspace, 'aba.log');
  const lockFile = lockPathFor(target);
  await writeLock(lockFile, { v: 2, pid: 999_998, host: os.hostname(), token: 'dead-token-2', at: Date.now() - 60_000 });

  // A 先拿住；B、C 随后尝试。A 持锁期间，锁文件里的 token 必须一直是 A 的。
  // A 的持有时间要给足，保证下面的抽查全部落在 A 持锁区间内（抽查约 300ms）。
  const first = holderChild({ target, log, holdMs: 2000 });
  // 等 A 真的进了临界区再放 B、C，确保它们是「后来者」
  for (let i = 0; i < 100; i += 1) {
    const text = await fs.readFile(log, 'utf8').catch(() => '');
    if (text.includes('ENTER')) break;
    await sleep(20);
  }
  const holderToken = JSON.parse(await fs.readFile(lockFile, 'utf8')).token;
  const others = [holderChild({ target, log, holdMs: 60 }), holderChild({ target, log, holdMs: 60 })];
  // 持锁期间反复抽查：token 不能变（变了就说明被别人抢走/移走）。
  // A 至少还持有 1 秒以上，抽查只跑约 300ms，不会越过它的释放点。
  for (let i = 0; i < 10; i += 1) {
    const now = await fs.readFile(lockFile, 'utf8').catch(() => null);
    assert.ok(now, 'A 还在持锁，锁文件不该消失');
    assert.equal(JSON.parse(now).token, holderToken, 'A 持锁期间锁被别的进程换掉了');
    await sleep(30);
  }
  const results = await Promise.all([first, ...others]);
  for (const result of results) assert.equal(result.code, 0, `子进程失败：${result.err || result.out}`);
  assert.equal(await assertNoOverlap(log), 3);
});

test('活着的持有者跑得再久也不被抢（不按时间判过期）', async () => {
  const target = path.join(workspace, 'long-lived.txt');
  const log = path.join(workspace, 'long-lived.log');
  const lockFile = lockPathFor(target);
  // 同机、pid 活着（就是本进程），但时间戳很旧：模拟「跑了很久的长任务」
  await writeLock(lockFile, {
    v: 2, pid: process.pid, host: os.hostname(), token: 'live-old-token',
    at: Date.now() - 3 * 60 * 60 * 1000, tool: 'promote-file',
  });
  const result = await holderChild({ target, log, timeoutMs: 500 });
  assert.notEqual(result.code, 0, '活着的持有者不该被抢锁');
  const text = await fs.readFile(log, 'utf8');
  assert.match(text, /LOCK_TIMEOUT/, `要如实报超时：${text}`);
  assert.match(text, /pid=/, '错误里要带持有者信息');
  assert.equal(await fs.readFile(log, 'utf8').then(() => true), true);
  // 锁文件必须原样保留（token 没被换掉、也没被删）
  const meta = JSON.parse(await fs.readFile(lockFile, 'utf8'));
  assert.equal(meta.token, 'live-old-token');
});

test('真正死掉的持有者能被安全恢复', async () => {
  const target = path.join(workspace, 'recover.txt');
  const lockFile = lockPathFor(target);
  await writeLock(lockFile, { v: 2, pid: 999_997, host: os.hostname(), token: 'dead-3', at: Date.now(), tool: 'promote-file' });
  let entered = false;
  await withPathLock(target, async () => { entered = true; }, { timeoutMs: 2000 });
  assert.equal(entered, true);
  assert.equal(await fs.stat(lockFile).then(() => true).catch(() => false), false);
});

test('读不出元数据的锁：不删、不抢，如实报 unreadable', async () => {
  const target = path.join(workspace, 'corrupt.txt');
  const lockFile = lockPathFor(target);
  const body = '{ this is not json';
  await fs.writeFile(lockFile, body, 'utf8');
  await assert.rejects(
    () => withPathLock(target, async () => 'never', { timeoutMs: 300 }),
    (error) => {
      assert.match(error.message, /LOCK_TIMEOUT/);
      assert.match(error.message, /读不出来/);
      assert.equal(error.state, 'unreadable');
      return true;
    },
  );
  assert.equal(await fs.readFile(lockFile, 'utf8'), body, '可疑锁必须原样保留，不能擅自删除');
});

test('别的主机的锁：不判过期、不抢，只如实报 foreign', async () => {
  const target = path.join(workspace, 'foreign.txt');
  const lockFile = lockPathFor(target);
  await writeLock(lockFile, { v: 2, pid: 4242, host: 'another-machine', token: 'foreign-token', at: Date.now() - 24 * 60 * 60 * 1000, tool: 'promote-file' });
  await assert.rejects(
    () => withPathLock(target, async () => 'never', { timeoutMs: 300 }),
    (error) => {
      assert.equal(error.state, 'foreign');
      assert.match(error.message, /别的主机/);
      return true;
    },
  );
  assert.equal(JSON.parse(await fs.readFile(lockFile, 'utf8')).token, 'foreign-token');
});

test('锁在临界区里被换掉（token 不匹配）：释放时不能删别人的锁', async () => {
  const target = path.join(workspace, 'stolen.txt');
  const lockFile = lockPathFor(target);
  let sawWarn = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { sawWarn.push(args.join(' ')); };
  try {
    await withPathLock(target, async () => {
      // 模拟「锁被别的进程接管」：直接改内容（真实场景是回收后重建）
      await writeLock(lockFile, { v: 2, pid: process.pid, host: os.hostname(), token: 'other-process-token', at: Date.now() });
    }, { timeoutMs: 2000 });
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(await fs.stat(lockFile).then(() => true).catch(() => false), true, '不是自己那份锁，绝不能删');
  assert.equal(JSON.parse(await fs.readFile(lockFile, 'utf8')).token, 'other-process-token');
  assert.ok(sawWarn.some((line) => /锁已易主/.test(line)), `要留下可诊断的 warn：${sawWarn.join('|')}`);
  await fs.unlink(lockFile).catch(() => {});
});

test('门闩被活进程占着：有界失败（LOCK_GATE_TIMEOUT），不会无限等', async () => {
  const target = path.join(workspace, 'gate-busy.txt');
  const lockFile = lockPathFor(target);
  const gate = gateFor(lockFile);
  await writeLock(gate, { v: 2, pid: process.pid, host: os.hostname(), token: 'gate-holder', at: Date.now() });
  const started = Date.now();
  try {
    await assert.rejects(
      () => withPathLock(target, async () => 'never', { timeoutMs: 5000, gateTimeoutMs: 300 }),
      /LOCK_GATE_TIMEOUT/,
    );
  } finally {
    await fs.unlink(gate).catch(() => {});
  }
  assert.ok(Date.now() - started < 3000, '门闩超时要有界');
});

test('门闩被死进程占着：能自愈并正常拿锁', async () => {
  const target = path.join(workspace, 'gate-dead.txt');
  const lockFile = lockPathFor(target);
  await writeLock(gateFor(lockFile), { v: 2, pid: 999_996, host: os.hostname(), token: 'dead-gate', at: Date.now() });
  let entered = false;
  await withPathLock(target, async () => { entered = true; }, { timeoutMs: 2000, gateTimeoutMs: 1000 });
  assert.equal(entered, true);
});

test('成功与抛错两条路径收尾后，目录里不留锁、门闩或临时文件', async () => {
  const dir = await scratch('lock-clean-');
  const target = path.join(dir, 'out.txt');
  await withPathLock(target, async () => 'ok', { timeoutMs: 2000 });
  await assert.rejects(() => withPathLock(target, async () => { throw new Error('boom'); }, { timeoutMs: 2000 }), /boom/);
  const left = await fs.readdir(dir);
  assert.deepEqual(left, [], `收尾后不该留任何东西，实际：${left.join('、')}`);
});

test('只删自己创建的 inode：同名文件被别人替换后不误删', async () => {
  const dir = await scratch('lock-inode-');
  const file = path.join(dir, 'target');
  await fs.writeFile(file, 'mine', 'utf8');
  const handle = await fs.open(file, 'r');
  try {
    // 同名路径被换成一个新文件（不同 inode）
    const other = path.join(dir, 'other');
    await fs.writeFile(other, 'theirs', 'utf8');
    await fs.rm(file);
    await fs.rename(other, file);
    assert.equal(await __test.removeIfSameFile(file, handle), false, '不是自己那个 inode，不能删');
    assert.equal(await fs.readFile(file, 'utf8'), 'theirs');
  } finally {
    await handle.close().catch(() => {});
  }
  // 同一个 inode 时才允许删
  const handle2 = await fs.open(file, 'r');
  try {
    assert.equal(await __test.removeIfSameFile(file, handle2), true);
    assert.equal(await fs.stat(file).then(() => true).catch(() => false), false);
  } finally {
    await handle2.close().catch(() => {});
  }
});

test('createLock：目标已存在时只报 busy，绝不覆盖别人的锁内容', async () => {
  const dir = await scratch('lock-create-');
  const lockFile = path.join(dir, '.x.lock');
  await fs.writeFile(lockFile, JSON.stringify({ token: 'existing', pid: 1, host: 'h' }), 'utf8');
  const result = await __test.createLock(lockFile, 'my-token', { tool: 'test' });
  assert.deepEqual(result, { created: false, busy: true });
  assert.equal(JSON.parse(await fs.readFile(lockFile, 'utf8')).token, 'existing');
  // 目录里不该留下临时文件
  assert.deepEqual(await fs.readdir(dir), ['.x.lock']);
});
