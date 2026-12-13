// 两次运行并列对比：逐步状态、耗时、输出与缺失步骤都能对上。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-compare-'));
process.env.MY_WORKSHOP_DATA_DIR = root;
after(async () => { await fs.rm(root, { recursive: true, force: true }).catch(() => {}); });

const service = await import('../src/core/service.mjs');
const { registerCapability } = await import('../src/core/registry.mjs');

registerCapability('cmp-echo', {
  boundary: 'transform', effect: 'pure', reversible: true, writes: false,
  inputSchema: { type: 'object', additionalProperties: true, properties: { text: { type: 'string' } } },
  outputSchema: { type: 'object', additionalProperties: true, properties: { text: { type: 'string' } } },
  run: async (input) => ({ text: `回声：${input?.text ?? ''}` }),
});

test('对比两次运行：同一 id 的步骤并排，输出与耗时各归各', async () => {
  const a = await service.startRun({ id: 'cmp-a', steps: [{ id: 's', capability: 'cmp-echo', input: { text: '甲' } }] }, {});
  await a.done;
  const b = await service.startRun({ id: 'cmp-b', steps: [{ id: 's', capability: 'cmp-echo', input: { text: '乙' } }] }, {});
  await b.done;
  const out = await service.compareRuns(a.runId, b.runId);
  assert.equal(out.rows.length, 1);
  assert.equal(out.rows[0].id, 's');
  assert.equal(out.rows[0].a.status, 'succeeded');
  assert.equal(out.rows[0].a.outputText, '回声：甲');
  assert.equal(out.rows[0].b.outputText, '回声：乙');
  assert.equal(out.a.programId, 'cmp-a');
  assert.equal(out.b.programId, 'cmp-b');
});

test('一边没有的步骤显示为 null，不把两边的步骤混在一起', async () => {
  const a = await service.startRun({ id: 'cmp-c', steps: [
    { id: 'one', capability: 'cmp-echo', input: { text: '1' } },
    { id: 'two', capability: 'cmp-echo', input: { text: '2' } },
  ] }, {});
  await a.done;
  const b = await service.startRun({ id: 'cmp-d', steps: [{ id: 'one', capability: 'cmp-echo', input: { text: '1' } }] }, {});
  await b.done;
  const out = await service.compareRuns(a.runId, b.runId);
  assert.deepEqual(out.rows.map((row) => row.id), ['one', 'two']);
  assert.equal(out.rows[1].a.status, 'succeeded');
  assert.equal(out.rows[1].b, null);
});
