// 执行正确性回归：步骤 id 不能越界写、schema 不能靠原型链绕过、
// 运行身份按数据根区分、恢复不误伤在跑的 run、取消是合作式、成功即落盘。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const roots = [];
async function tempRoot(tag) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `my-workshop-integrity-${tag}-`));
  roots.push(dir);
  return dir;
}
after(async () => {
  for (const dir of roots) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

const rootA = await tempRoot('a');
process.env.MY_WORKSHOP_DATA_DIR = rootA;
const service = await import('../src/core/service.mjs');
const { registerCapability } = await import('../src/core/registry.mjs');
const { validate } = await import('../src/core/validate.mjs');

const OBJECT = { type: 'object', additionalProperties: false, properties: {} };
registerCapability('it-big', {
  boundary: 'transform', effect: 'pure', reversible: true, writes: false,
  inputSchema: OBJECT, outputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  run: async () => ({ text: 'x'.repeat(3000) }),
});
registerCapability('it-slow', {
  boundary: 'transform', effect: 'pure', reversible: true, writes: false,
  inputSchema: OBJECT, outputSchema: OBJECT,
  run: () => new Promise((resolve) => setTimeout(() => resolve({}), 250)),
});
registerCapability('it-cooperative', {
  boundary: 'transform', effect: 'pure', reversible: true, writes: false,
  inputSchema: OBJECT, outputSchema: OBJECT,
  run: (input, ctx) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({}), 10_000);
    ctx.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      const error = new Error('STEP_ABORTED');
      error.retryable = false;
      reject(error);
    }, { once: true });
  }),
});
registerCapability('it-usage', {
  boundary: 'transform', effect: 'pure', reversible: true, writes: false,
  inputSchema: OBJECT,
  outputSchema: { type: 'object', properties: { usage: { type: 'object' } } },
  run: async () => ({ usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
});

test('步骤 id 想当路径用：提交时就拒，不会写出 run 目录', async () => {
  await assert.rejects(
    () => service.startRun({ id: 'evil', steps: [{ id: '../../escape', capability: 'it-big', input: {} }] }, {}),
    /PROGRAM_INVALID:.*id/,
  );
  await assert.rejects(
    () => service.startRun({ id: 'evil', steps: [{ id: 'a\\b', capability: 'it-big', input: {} }] }, {}),
    /PROGRAM_INVALID/,
  );
  await assert.rejects(
    () => service.startRun({ id: 'evil', steps: [{ id: 'C:evil', capability: 'it-big', input: {} }] }, {}),
    /PROGRAM_INVALID/,
  );
});

test('schema：required 与 additionalProperties 只认自有属性，原型链名字绕不过', () => {
  assert.throws(() => validate({}, { type: 'object', required: ['constructor'] }), /SCHEMA_INVALID:\$\.constructor:必填字段缺失/);
  assert.throws(() => validate({}, { type: 'object', required: ['toString'] }), /必填字段缺失/);
  assert.throws(
    () => validate({ toString: 'x' }, { type: 'object', additionalProperties: false, properties: {} }),
    /多余字段/,
  );
  assert.doesNotThrow(() => validate({ a: 1 }, { type: 'object', required: ['a'], additionalProperties: false, properties: { a: { type: 'number' } } }));
});

test('成功即落盘：输出归档在 run 目录里，summary 只留指针；不留临时文件', async () => {
  const { runId, done } = await service.startRun({ id: 'it-big-program', steps: [{ id: 'big', capability: 'it-big', input: {} }] }, {});
  const summary = await done;
  assert.equal(summary.status, 'succeeded');
  const step = summary.steps[0];
  assert.equal(step.output.elided, true, '3000 字输出应挪盘');
  assert.match(step.output.ref, /^logs\/steps\/001-big\.output\.json$/);
  const file = path.join(rootA, 'runs', runId, step.output.ref);
  const stored = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(stored.output.text.length, 3000);
  const files = await fs.readdir(path.dirname(file));
  assert.equal(files.some((name) => name.includes(String(process.pid)) && name.endsWith('.tmp')), false, '不能留临时文件');
});

test('运行身份按数据根区分：两个车间有同名 runId 也不串', async () => {
  // 用两个全新数据根，保证各自从 001 开始，才真的撞号
  const rootA2 = await tempRoot('iso-a');
  const rootB = await tempRoot('iso-b');
  process.env.MY_WORKSHOP_DATA_DIR = rootA2;
  const a = await service.startRun({ id: 'root-a', steps: [{ id: 's', capability: 'it-big', input: {} }] }, {});
  await a.done;
  process.env.MY_WORKSHOP_DATA_DIR = rootB;
  const b = await service.startRun({ id: 'root-b', steps: [{ id: 's', capability: 'it-slow', input: {} }] }, {});
  await b.done;
  assert.equal(a.runId, b.runId, '两边各自从 001 开始，runId 本来就会撞');

  process.env.MY_WORKSHOP_DATA_DIR = rootA2;
  assert.equal((await service.inspectRun(a.runId)).summary.programId, 'root-a');
  process.env.MY_WORKSHOP_DATA_DIR = rootB;
  assert.equal((await service.inspectRun(b.runId)).summary.programId, 'root-b');
  process.env.MY_WORKSHOP_DATA_DIR = rootA;
});

test('recoverRuns 不会把本进程还在跑的 run 提前判成 abandoned', async () => {
  process.env.MY_WORKSHOP_DATA_DIR = rootA;
  const { runId, done } = await service.startRun({ id: 'it-live', steps: [{ id: 's', capability: 'it-slow', input: {} }] }, {});
  const recovered = await service.recoverRuns();
  assert.equal(recovered.some((item) => item.runId === runId), false, '在跑的 run 不该被恢复');
  const live = await service.inspectRun(runId);
  assert.equal(live.live, true);
  assert.equal(live.state, 'running');
  await done;
});

test('取消（本进程、合作）：确认停下才报 cancelled，不是把请求当结果', async () => {
  process.env.MY_WORKSHOP_DATA_DIR = rootA;
  const { runId, done } = await service.startRun({ id: 'it-cancel', steps: [{ id: 's', capability: 'it-cooperative', input: {} }] }, {});
  const result = await service.cancelRun(runId, { waitMs: 5000 });
  await done.catch(() => {});
  assert.equal(result.cancelRequested, true);
  assert.equal(result.cancelled, true);
  assert.equal(result.status, 'cancelled');
  const inspected = await service.inspectRun(runId);
  assert.equal(inspected.state, 'cancelled');
});

test('map：commit 能力不许并行重放；map 里的用量要累计', async () => {
  await assert.rejects(
    () => service.startRun({
      id: 'it-map-commit',
      steps: [{ id: 'm', capability: 'promote-file', input: { path: '$item', name: '$item' }, map: '$input.items' }],
    }, { items: ['a'] }),
    /PROGRAM_INVALID.*map.*commit/,
  );

  const { done } = await service.startRun({
    id: 'it-map-usage',
    steps: [{ id: 'm', capability: 'it-usage', input: {}, map: '$input.items' }],
  }, { items: [1, 2, 3] });
  const summary = await done;
  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.usage.total_tokens, 15, '三个元素各 5 token，要累计成 15');
  assert.equal(summary.usage.prompt_tokens, 9);
});
