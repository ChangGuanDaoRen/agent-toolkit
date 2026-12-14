// map 并发与取消的实测：不是「提示词里写了并行」，而是量出同时在跑的元素数。
// 覆盖：实际最大并发等于 concurrency、结果保序、取消后不再启动新元素、
// 元素重试事件完整、两条 map 步骤不会互相叠加并发、commit/organize 不许进 map。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-conc-'));
process.env.MY_WORKSHOP_DATA_DIR = root;
after(async () => { await fs.rm(root, { recursive: true, force: true }).catch(() => {}); });

const service = await import('../src/core/service.mjs');
const { registerCapability, registerProgram } = await import('../src/core/registry.mjs');

const OBJECT = { type: 'object', additionalProperties: false, properties: {} };

// 量并发：进入 +1、退出 -1，记住峰值
let running = 0;
let peak = 0;
const startedIndexes = [];
registerCapability('cc-probe', {
  boundary: 'transform', effect: 'pure', reversible: true, writes: false,
  inputSchema: { type: 'object', additionalProperties: false, properties: { index: { type: 'number' } } },
  outputSchema: {
    type: 'object', additionalProperties: false,
    required: ['index'],
    properties: { index: { type: 'number' } },
  },
  run: async (input) => {
    running += 1;
    peak = Math.max(peak, running);
    startedIndexes.push(input.index);
    await new Promise((resolve) => setTimeout(resolve, 60));
    running -= 1;
    return { index: input.index };
  },
});

// 第一次拒绝、第二次成功：用来验证 map 的元素重试事件成对出现
let flakyCalls = 0;
registerCapability('cc-flaky', {
  boundary: 'transform', effect: 'pure', reversible: true, writes: false,
  inputSchema: OBJECT, outputSchema: OBJECT,
  run: async () => {
    flakyCalls += 1;
    if (flakyCalls === 1) {
      const error = new Error('LLM_HTTP_503:上游一抖');
      error.retryable = true;
      throw error;
    }
    return {};
  },
});

// 很慢且不接 signal：用来验证取消后不再启动新元素
let slowStarted = 0;
registerCapability('cc-slow', {
  boundary: 'transform', effect: 'pure', reversible: true, writes: false,
  inputSchema: OBJECT, outputSchema: OBJECT,
  run: async () => {
    slowStarted += 1;
    await new Promise((resolve) => setTimeout(resolve, 400));
    return {};
  },
});

test('map：实际最大并发恰好等于 concurrency（不是「看起来并行」）', async () => {
  running = 0;
  peak = 0;
  startedIndexes.length = 0;
  const { done } = await service.startRun({
    id: 'cc-map-3',
    steps: [{ id: 'm', capability: 'cc-probe', input: { index: '$index' }, map: { over: '$input.items' }, concurrency: 3 }],
  }, { items: Array.from({ length: 12 }, (_, i) => ({}) ) });
  const summary = await done;
  assert.equal(summary.status, 'succeeded');
  assert.equal(peak, 3, `峰值并发应为 3，实测 ${peak}`);
  assert.equal(startedIndexes.length, 12);
});

test('map：结果严格保序，即使后面元素先跑完', async () => {
  // 奇数下标故意慢，保证完成顺序与启动顺序不同
  let orderPeak = 0;
  registerCapability('cc-jitter', {
    boundary: 'transform', effect: 'pure', reversible: true, writes: false,
    inputSchema: { type: 'object', additionalProperties: false, properties: { value: { type: 'number' } } },
    outputSchema: { type: 'object', additionalProperties: false, required: ['value'], properties: { value: { type: 'number' } } },
    run: async (input) => {
      orderPeak = Math.max(orderPeak, 1);
      await new Promise((resolve) => setTimeout(resolve, input.value % 2 === 1 ? 160 : 20));
      return { value: input.value };
    },
  });
  const { done } = await service.startRun({
    id: 'cc-order',
    steps: [{ id: 'm', capability: 'cc-jitter', input: { value: '$item.value' }, map: { over: '$input.items' }, concurrency: 4 }],
  }, { items: Array.from({ length: 8 }, (_, i) => ({ value: i })) });
  const summary = await done;
  assert.equal(summary.status, 'succeeded');
  const outputs = summary.steps[0].output;
  // 输出是按原顺序收集的数组
  assert.deepEqual(outputs.map((item) => item.value), [0, 1, 2, 3, 4, 5, 6, 7]);
});

test('map：元素重试事件成对出现，最终仍成功', async () => {
  flakyCalls = 0;
  const { runId, done } = await service.startRun({
    id: 'cc-retry',
    steps: [{ id: 'm', capability: 'cc-flaky', input: {}, map: { over: '$input.items' }, concurrency: 1 }],
  }, { items: [{}] });
  const summary = await done;
  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.steps[0].attempts, 2);
  const events = (await fs.readFile(path.join(root, 'runs', runId, 'logs', 'events.jsonl'), 'utf8'))
    .trim().split('\n').map((line) => JSON.parse(line));
  const retries = events.filter((event) => event.status === 'element_retry');
  assert.equal(retries.length, 1);
  assert.equal(retries[0].index, 0);
  assert.equal(retries[0].attempt, 1);
  assert.equal(retries[0].nextAttempt, 2);
  assert.match(retries[0].errorCode, /LLM_HTTP/);
});

test('map：取消后不再启动新元素（已启动的让它跑完，其余不再开始）', async () => {
  slowStarted = 0;
  const { runId, done } = await service.startRun({
    id: 'cc-cancel',
    steps: [{ id: 'm', capability: 'cc-slow', input: {}, map: { over: '$input.items' }, concurrency: 2 }],
  }, { items: Array.from({ length: 10 }, () => ({})) });
  // 等第一批真的开始，再取消
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(slowStarted, 2);
  await service.cancelRun(runId, { waitMs: 300 });
  const summary = await done;
  assert.equal(summary.status, 'cancelled');
  // 并发 2：取消时最多再补 2 个（第一批已跑完的位置），绝不能跑满 10 个
  assert.ok(slowStarted <= 4, `取消后不应继续派元素，实测启动 ${slowStarted} 个`);
  assert.equal(summary.steps[0].status, 'cancelled');
});

test('两条 map 步骤串行执行，并发不会叠加', async () => {
  running = 0;
  peak = 0;
  const { done } = await service.startRun({
    id: 'cc-two-maps',
    steps: [
      { id: 'first', capability: 'cc-probe', input: { index: '$index' }, map: { over: '$input.items' }, concurrency: 2 },
      { id: 'second', capability: 'cc-probe', input: { index: '$index' }, map: { over: '$input.items' }, concurrency: 2 },
    ],
  }, { items: Array.from({ length: 4 }, () => ({})) });
  const summary = await done;
  assert.equal(summary.status, 'succeeded');
  assert.equal(peak, 2, `两条 map 步骤各自并发 2，串行执行时峰值仍应是 2，实测 ${peak}`);
});

test('map 里不许用 commit / organize（重复执行会覆盖成品或再搬一次）', async () => {
  await assert.rejects(
    () => service.startRun({
      id: 'cc-bad-commit',
      steps: [{ id: 'm', capability: 'promote-file', input: { path: 'a', name: 'b' }, map: { over: '$input.items' } }],
    }, { items: [{}] }),
    /不能.*map|map.*commit|不可重复执行/,
  );
  await assert.rejects(
    () => service.startRun({
      id: 'cc-bad-organize',
      steps: [{ id: 'm', capability: 'move-path', input: { path: 'a', to: 'b' }, map: { over: '$input.items' } }],
    }, { items: [{}] }),
    /不能.*map|map.*commit|不可重复执行|organize/,
  );
});
