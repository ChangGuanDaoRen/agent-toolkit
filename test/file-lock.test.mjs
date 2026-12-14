// core/file-lock：按路径串行、失败不阻塞后续、队列清空后不残留、Windows 瞬时错误有界重试。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withFileLock, lockSize, renameWithRetry } from '../src/core/file-lock.mjs';

test('withFileLock：同一 key 串行（后一个一定等前一个结束），不同 key 并行', async () => {
  const order = [];
  const slow = withFileLock('k1', async () => {
    order.push('a-start');
    await new Promise((resolve) => setTimeout(resolve, 40));
    order.push('a-end');
  });
  const fast = withFileLock('k1', async () => { order.push('b'); });
  await Promise.all([slow, fast]);
  assert.deepEqual(order, ['a-start', 'a-end', 'b'], '同 key 必须排队，b 不能在 a 结束前跑');

  const started = [];
  await Promise.all([
    withFileLock('k2', async () => { started.push('k2'); }),
    withFileLock('k3', async () => { started.push('k3'); }),
  ]);
  assert.deepEqual(started.sort(), ['k2', 'k3']);
});

test('withFileLock：一条抛错不阻塞后面的，也不会把错误吞掉', async () => {
  const errors = [];
  const bad = withFileLock('k4', async () => { throw new Error('boom'); }).catch((error) => { errors.push(error.message); });
  const good = withFileLock('k4', async () => 'ok');
  const [, value] = await Promise.all([bad, good]);
  assert.deepEqual(errors, ['boom']);
  assert.equal(value, 'ok');
});

test('withFileLock：队列空了要清掉键，长期运行不攒垃圾', async () => {
  const before = lockSize();
  await withFileLock('k5', async () => {});
  await withFileLock('k6', async () => {});
  // 让 cleanup 的微任务跑完
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(lockSize(), before, `锁表应回到原大小：${lockSize()} vs ${before}`);
});

test('renameWithRetry：普通改名声效；源不存在时抛真实 errno，不无限重试', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lock-'));
  const from = path.join(dir, 'a.txt');
  const to = path.join(dir, 'b.txt');
  await fs.writeFile(from, 'x', 'utf8');
  await renameWithRetry(from, to);
  assert.equal(await fs.readFile(to, 'utf8'), 'x');

  const started = Date.now();
  await assert.rejects(() => renameWithRetry(path.join(dir, 'nope'), to), (error) => error.code === 'ENOENT');
  assert.ok(Date.now() - started < 500, 'ENOENT 不是瞬时错误，不该重试等待');
  await fs.rm(dir, { recursive: true, force: true });
});
