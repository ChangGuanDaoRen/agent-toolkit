// 面板执行前预览：同一套 validateProgram、不建 run、非法工序看得见。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-panel-preview-'));
after(async () => { await fs.rm(root, { recursive: true, force: true }).catch(() => {}); });

const workshop = path.join(root, 'probe-shop');
await fs.mkdir(path.join(workshop, 'programs', 'ok'), { recursive: true });
await fs.mkdir(path.join(workshop, 'programs', 'bad'), { recursive: true });
await fs.writeFile(path.join(workshop, 'programs', 'ok', 'manifest.json'), JSON.stringify({ title: '预览样例' }), 'utf8');
await fs.writeFile(path.join(workshop, 'programs', 'ok', 'program.json'), JSON.stringify({
  id: 'ok',
  steps: [
    { id: 'r', capability: 'read-file', input: { path: '$input.from' } },
    { id: 'd', capability: 'draft', input: { materials: '$steps.r.output.base64' } },
  ],
}), 'utf8');
await fs.writeFile(path.join(workshop, 'programs', 'bad', 'manifest.json'), JSON.stringify({ title: '坏样例' }), 'utf8');
await fs.writeFile(path.join(workshop, 'programs', 'bad', 'program.json'), JSON.stringify({
  id: 'bad',
  steps: [{ id: 'r', capability: 'read-file', input: { path: '$steps.missing.output.base64' } }],
}), 'utf8');

const port = 18000 + Math.floor(Math.random() * 900);
const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'panel.mjs'), '--workshop', workshop, '--port', String(port)], {
  env: { ...process.env, MY_WORKSHOP_DATA_DIR: path.join(workshop, '.my-workshop') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
after(() => { try { child.kill(); } catch { /* 已退出 */ } });

const base = `http://127.0.0.1:${port}`;
async function waitReady() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/workshops`);
      if (response.ok) return;
    } catch { /* 还没起来 */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('面板没起来');
}

test('预览用同一编译逻辑：给出模型调用、写盘与产物字段；不产生 run 目录', async () => {
  await waitReady();
  const state = await (await fetch(`${base}/api/workshops`)).json();
  const wsId = state.workshops?.[0]?.id;
  assert.ok(wsId, '应能发现单个车间');
  const detail = await (await fetch(`${base}/api/w/${wsId}/program/ok`)).json();
  assert.equal(detail.previewError, null);
  assert.equal(detail.preview.stepCount, 2);
  assert.equal(detail.preview.modelCalls, 1);
  assert.equal(detail.preview.writes, 0);
  const runsDir = path.join(workshop, '.my-workshop', 'runs');
  const exists = await fs.stat(runsDir).then(() => true).catch(() => false);
  assert.equal(exists, false, '预览不能建 run');
});

test('非法工序在预览阶段就报错，不用等运行', async () => {
  await waitReady();
  const state = await (await fetch(`${base}/api/workshops`)).json();
  const wsId = state.workshops?.[0]?.id;
  const detail = await (await fetch(`${base}/api/w/${wsId}/program/bad`)).json();
  assert.equal(detail.preview, null);
  assert.match(detail.previewError, /PROGRAM_REF_UNRESOLVED/);
});
