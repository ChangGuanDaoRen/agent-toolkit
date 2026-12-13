// 批处理进度与异步等待：元素事件逐条可见、并发度可配、wait 不轮询、超时如实报。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-progress-'));
process.env.MY_WORKSHOP_DATA_DIR = root;
after(async () => { await fs.rm(root, { recursive: true, force: true }).catch(() => {}); });

const service = await import('../src/core/service.mjs');
const { registerCapability } = await import('../src/core/registry.mjs');
const OBJECT = { type: 'object', additionalProperties: false, properties: {} };

registerCapability('pw-step', {
  boundary: 'transform', effect: 'pure', reversible: true, writes: false,
  inputSchema: OBJECT, outputSchema: OBJECT,
  run: async () => { await new Promise((resolve) => setTimeout(resolve, 120)); return {}; },
});
let pwAttempts = 0;
registerCapability('pw-flaky', {
  boundary: 'transform', effect: 'pure', reversible: true, writes: false,
  inputSchema: OBJECT, outputSchema: OBJECT,
  run: async () => {
    pwAttempts += 1;
    if (pwAttempts === 1) {
      const error = new Error('LLM_HTTP_500:上游抖了一下');
      error.retryable = true;
      throw error;
    }
    return {};
  },
});
registerCapability('pw-slow', {
  boundary: 'transform', effect: 'pure', reversible: true, writes: false,
  inputSchema: OBJECT, outputSchema: OBJECT,
  run: async () => { await new Promise((resolve) => setTimeout(resolve, 900)); return {}; },
});

test('map：开始即 running，逐元素事件齐全，进度落在 summary 里', async () => {
  const { runId, done } = await service.startRun({
    id: 'pw-map',
    steps: [{ id: 'm', capability: 'pw-step', input: {}, map: '$input.items', concurrency: 2 }],
  }, { items: [0, 1, 2] });
  const summary = await done;
  assert.equal(summary.status, 'succeeded');
  const step = summary.steps[0];
  assert.equal(step.mapped, true);
  assert.deepEqual(
    { total: step.progress.total, done: step.progress.done, succeeded: step.progress.succeeded, failed: step.progress.failed },
    { total: 3, done: 3, succeeded: 3, failed: 0 },
  );
  const lines = (await fs.readFile(path.join(root, 'runs', runId, 'logs', 'events.jsonl'), 'utf8'))
    .trim().split('\n').map((line) => JSON.parse(line));
  const elementStarted = lines.filter((line) => line.status === 'element_started');
  const elementSucceeded = lines.filter((line) => line.status === 'element_succeeded');
  assert.equal(elementStarted.length, 3);
  assert.equal(elementSucceeded.length, 3);
  assert.deepEqual(elementStarted.map((line) => line.index).sort(), [0, 1, 2]);
  assert.deepEqual(elementSucceeded.map((line) => line.index).sort(), [0, 1, 2]);
  assert.ok(elementSucceeded.every((line) => typeof line.durationMs === 'number' && line.durationMs >= 100));
  const seqs = lines.map((line) => line.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), '并发写事件也要按 seq 有序');
});

test('map 重试：发 element_retry，带原始失败与下一次尝试；最终成功', async () => {
  pwAttempts = 0;
  const { runId, done } = await service.startRun({
    id: 'pw-retry',
    steps: [{ id: 'm', capability: 'pw-flaky', input: {}, map: '$input.items' }],
  }, { items: [1] });
  const summary = await done;
  assert.equal(summary.status, 'succeeded');
  const lines = (await fs.readFile(path.join(root, 'runs', runId, 'logs', 'events.jsonl'), 'utf8'))
    .trim().split('\n').map((line) => JSON.parse(line));
  const retry = lines.find((line) => line.status === 'element_retry');
  assert.ok(retry, '要有重试事件');
  assert.equal(retry.attempt, 1);
  assert.equal(retry.nextAttempt, 2);
  assert.match(retry.error, /LLM_HTTP_500/);
  assert.equal(retry.index, 0);
});

test('并发度超出范围在提交时拒；合法值进得去', async () => {
  await assert.rejects(
    () => service.startRun({ id: 'pw-bad', steps: [{ id: 'm', capability: 'pw-step', input: {}, map: '$input.items', concurrency: 0 }] }, { items: [1] }),
    /concurrency/,
  );
  await assert.rejects(
    () => service.startRun({ id: 'pw-bad', steps: [{ id: 'm', capability: 'pw-step', input: {}, map: '$input.items', concurrency: 99 }] }, { items: [1] }),
    /concurrency/,
  );
  const { done } = await service.startRun({ id: 'pw-ok', steps: [{ id: 'm', capability: 'pw-step', input: {}, map: '$input.items', concurrency: 3 }] }, { items: [1] });
  assert.equal((await done).status, 'succeeded');
});

test('wait：已完成的立刻回；超时如实报 timedOut 与当前状态；再等一次拿到结果', async () => {
  const finished = await service.startRun({ id: 'pw-fast', steps: [{ id: 's', capability: 'pw-step', input: {} }] }, {});
  await finished.done;
  const quick = await service.waitRun(finished.runId, { timeoutMs: 5000 });
  assert.equal(quick.timedOut, false);
  assert.equal(quick.summary.status, 'succeeded');

  const slow = await service.startRun({ id: 'pw-slow', steps: [{ id: 's', capability: 'pw-slow', input: {} }] }, {});
  const partial = await service.waitRun(slow.runId, { timeoutMs: 150 });
  assert.equal(partial.timedOut, true);
  assert.equal(partial.state, 'running');
  const final = await service.waitRun(slow.runId, { timeoutMs: 5000 });
  await slow.done;
  assert.equal(final.timedOut, false);
  assert.equal(final.summary.status, 'succeeded');
});
