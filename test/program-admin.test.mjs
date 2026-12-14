// 工序管理接口：新建要过同一个 validateProgram、归档只移目录；车间设置能读写。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-admin-'));
after(async () => { await fs.rm(root, { recursive: true, force: true }).catch(() => {}); });
const workshop = path.join(root, 'admin-shop');
await fs.mkdir(path.join(workshop, 'programs'), { recursive: true });

const port = 18100 + Math.floor(Math.random() * 800);
const panel = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'panel.mjs'), '--workshop', workshop, '--port', String(port)], {
  env: { ...process.env, MY_WORKSHOP_DATA_DIR: path.join(workshop, '.my-workshop') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
after(() => { try { panel.kill(); } catch { /* 已退出 */ } });

const base = `http://127.0.0.1:${port}`;
async function ready() {
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`${base}/api/workshops`)).ok) return; } catch { /* 还没起 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('面板没起来');
}
const post = (pathName, body) => fetch(`${base}${pathName}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
let wsId = '';

test('新建工序：写 programs/<id>/ 且出现在 overview；非法步骤不落盘', async () => {
  await ready();
  wsId = (await (await fetch(`${base}/api/workshops`)).json()).workshops[0].id;
  const ok = await (await post(`/api/w/${wsId}/program`, { id: 'made-by-ui', title: '手建', steps: [{ id: 'r', capability: 'read-file', input: { path: '$input.from' } }] })).json();
  assert.equal(ok.id, 'made-by-ui');
  const manifest = JSON.parse(await fs.readFile(path.join(workshop, 'programs', 'made-by-ui', 'manifest.json'), 'utf8'));
  assert.equal(manifest.title, '手建');
  const overview = await (await fetch(`${base}/api/w/${wsId}/overview?refresh=1`)).json();
  assert.ok(overview.programs.some((program) => program.id === 'made-by-ui'));

  const bad = await post(`/api/w/${wsId}/program`, { id: 'bad-one', steps: [{ id: 'x', capability: 'no-such-capability', input: {} }] });
  assert.equal(bad.status >= 400, true);
  const exists = await fs.stat(path.join(workshop, 'programs', 'bad-one')).then(() => true).catch(() => false);
  assert.equal(exists, false, '编译不过的工序不能写盘');
});

test('归档工序：目录移到 _archived，列表里消失', async () => {
  await ready();
  const out = await (await post(`/api/w/${wsId}/program/made-by-ui/archive`, {})).json();
  assert.match(out.archivedTo, /programs[\\/]_archived[\\/]made-by-ui-/);
  assert.equal(await fs.stat(path.join(workshop, 'programs', 'made-by-ui')).then(() => true).catch(() => false), false);
  const overview = await (await fetch(`${base}/api/w/${wsId}/overview?refresh=1`)).json();
  assert.equal(overview.programs.some((program) => program.id === 'made-by-ui'), false);
});

test('车间设置：读根保存后可读回；不存在的目录被拒', async () => {
  await ready();
  const readRoot = path.join(root, 'read-root');
  await fs.mkdir(readRoot, { recursive: true });
  const saved = await (await post(`/api/w/${wsId}/settings`, { readRoots: [readRoot] })).json();
  assert.deepEqual(saved.readRoots, [readRoot]);
  const back = await (await fetch(`${base}/api/w/${wsId}/settings`)).json();
  assert.deepEqual(back.readRoots, [readRoot]);
  const bad = await post(`/api/w/${wsId}/settings`, { readRoots: [path.join(root, 'nope')] });
  assert.equal(bad.status >= 400, true);
});
