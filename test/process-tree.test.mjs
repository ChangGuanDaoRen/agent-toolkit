// 进程树终止与原子写临时文件清理。
// 进程树这块必须用真进程（worker + 它拉起的孙进程），否则测的只是函数返回值。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const runner = await import(pathToFileURL(path.join(root, 'src', 'core', 'runner.mjs')).href);

const dirs = [];
const extraPids = [];

before(async () => { /* 每个用例自造目录 */ });

after(async () => {
  for (const pid of extraPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* 已经没了 */ }
  }
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function scratch(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitGone(pid, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/** 起一个「带孙进程」的进程：detached 起（POSIX 下成为进程组组长），把两个 pid 写文件。 */
async function spawnTree(dir, tag) {
  const pidsFile = path.join(dir, `pids-${tag}.json`);
  const script = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
fs.writeFileSync(process.env.PIDS_FILE, JSON.stringify({ parent: process.pid, grandchild: grandchild.pid }));
setTimeout(() => {}, 60000);
`;
  const child = spawn(process.execPath, ['-e', script], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, PIDS_FILE: pidsFile },
  });
  child.unref();
  extraPids.push(child.pid);
  for (let i = 0; i < 100; i += 1) {
    try {
      const pids = JSON.parse(await fs.readFile(pidsFile, 'utf8'));
      if (pids?.parent && pids?.grandchild) return pids;
    } catch { /* 还没写出来 */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('带孙进程的测试进程没能在 5 秒内就位');
}

test('killTree：worker 与它拉起的孙进程一起结束，且不碰无关进程', async () => {
  const dir = await scratch('tree-');
  const tree = await spawnTree(dir, 'a');
  const unrelated = await spawnTree(dir, 'b');
  assert.ok(alive(tree.parent), '测试进程本身要活着');
  assert.ok(alive(tree.grandchild), '孙进程要活着');

  const result = await runner.killTree(tree.parent);
  if (process.platform === 'win32') {
    assert.equal(result.method, 'taskkill-tree');
  } else {
    // POSIX：应当是按进程组结束（detached 起的进程自己是组长）
    assert.equal(result.method, 'process-group', `实际用了 ${result.method}；pgid=${result.pgid}`);
    assert.equal(result.groupVerified, true);
  }
  assert.equal(await waitGone(tree.parent), true, 'worker 主进程必须结束');
  assert.equal(await waitGone(tree.grandchild), true, '孙进程不能遗留');
  // 无关进程（另一条 run 的树）必须原样活着
  assert.equal(alive(unrelated.parent), true, '不许误杀别的任务的进程');
  assert.equal(alive(unrelated.grandchild), true);
  await runner.killTree(unrelated.parent);
  assert.equal(await waitGone(unrelated.parent), true);
  assert.equal(await waitGone(unrelated.grandchild), true);
});

test('killTree：pid 不存在时安静返回，不抛错', async () => {
  const result = await runner.killTree(999_995);
  assert.ok(['already-gone', 'pid', 'process-group', 'taskkill-tree', 'noop'].includes(result.method));
  assert.equal((await runner.killTree(0)).method, 'noop');
  assert.equal((await runner.killTree(-5)).method, 'noop');
});

/* ---------------- writeFileAtomic ---------------- */

const { writeFileAtomic } = runner.__test ?? {};

test('writeFileAtomic：成功写入不留临时文件，内容完整替换', async () => {
  assert.ok(writeFileAtomic, 'runner 要导出 __test.writeFileAtomic');
  const dir = await scratch('atomic-');
  const file = path.join(dir, 'summary.json');
  await writeFileAtomic(file, '{"a":1}');
  assert.equal(await fs.readFile(file, 'utf8'), '{"a":1}');
  await writeFileAtomic(file, '{"a":2}');
  assert.equal(await fs.readFile(file, 'utf8'), '{"a":2}');
  assert.deepEqual(await fs.readdir(dir), ['summary.json'], '不该留下 .tmp');
});

test('writeFileAtomic：rename 失败后清掉自己的临时文件，不误删别人', async () => {
  assert.ok(writeFileAtomic, 'runner 要导出 __test.writeFileAtomic');
  const dir = await scratch('atomic-fail-');
  // 目标是目录：rename(tmp → dir) 在 Windows/POSIX 上都会失败
  const asDir = path.join(dir, 'target.json');
  await fs.mkdir(asDir, { recursive: true });
  const other = path.join(dir, `target.json.99999.deadbeef.tmp`);
  await fs.writeFile(other, '别人的临时文件', 'utf8');

  await assert.rejects(() => writeFileAtomic(asDir, 'x'));
  const left = await fs.readdir(dir);
  assert.ok(!left.some((name) => /^\S+\.\d+\.[0-9a-f]{10}\.tmp$/.test(name)), `失败后不该留下自己的 .tmp：${left.join('、')}`);
  assert.equal(await fs.readFile(other, 'utf8'), '别人的临时文件', '别人名字不同的临时文件不能被误删');
  await fs.rm(other, { force: true });
});

test('writeFileAtomic：并发写同一个文件时临时名互不相同，结果不串', async () => {
  assert.ok(writeFileAtomic, 'runner 要导出 __test.writeFileAtomic');
  const dir = await scratch('atomic-concurrent-');
  const file = path.join(dir, 'state.json');
  const payloads = Array.from({ length: 12 }, (_, index) => JSON.stringify({ index }));
  await Promise.all(payloads.map((text) => writeFileAtomic(file, text)));
  const final = await fs.readFile(file, 'utf8');
  assert.ok(payloads.includes(final), `最终内容必须是某一次完整写入，实际 ${final}`);
  assert.deepEqual(await fs.readdir(dir), ['state.json'], '并发写入也不该留 .tmp');
});
