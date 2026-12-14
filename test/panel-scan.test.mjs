// 面板的车间发现与身份：刷新要真的重扫；不同路径同名目录不能互相覆盖。
// 这里是后端契约，前端交互（点刷新、Toast、卡片）在 scripts/ui-ux-check.mjs 里用真浏览器验证。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-panel-scan-'));
const scanRoot = path.join(root, 'roots');
await fs.mkdir(scanRoot, { recursive: true });

async function makeWorkshop(dir) {
  await fs.mkdir(path.join(dir, '.my-workshop', 'runs'), { recursive: true });
  await fs.mkdir(path.join(dir, 'programs'), { recursive: true });
  return dir;
}

const alpha = await makeWorkshop(path.join(scanRoot, 'alpha'));
const dupA = await makeWorkshop(path.join(scanRoot, 'a', 'dup'));
const dupB = await makeWorkshop(path.join(scanRoot, 'b', 'dup'));

const children = [];
after(async () => {
  for (const child of children) { try { child.kill(); } catch { /* 已退出 */ } }
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

async function startPanel(env = {}) {
  const port = 18200 + Math.floor(Math.random() * 700);
  const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'panel.mjs'), '--port', String(port)], {
    env: { ...process.env, MY_WORKSHOP_SCAN_ROOTS: scanRoot, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      if ((await fetch(`${base}/api/console`)).ok) return { base, child };
    } catch { /* 还没起来 */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('面板没起来');
}

test('运行期间新建的车间：刷新（rescan）后出现，不刷新则不出现', async () => {
  const { base } = await startPanel();
  const boot = await (await fetch(`${base}/api/console`)).json();
  assert.ok(boot.workshops.some((ws) => ws.name === 'alpha'), '启动时应该有 alpha');
  assert.equal(boot.workshops.some((ws) => ws.name === 'beta'), false);

  await makeWorkshop(path.join(scanRoot, 'beta'));
  const stale = await (await fetch(`${base}/api/console`)).json();
  assert.equal(stale.workshops.some((ws) => ws.name === 'beta'), false, '普通轮询不该重新发现');

  const refreshed = await (await fetch(`${base}/api/console?recover=1`)).json();
  assert.ok(refreshed.workshops.some((ws) => ws.name === 'beta'), '刷新后应该能发现 beta');
  assert.deepEqual(refreshed.scan.added.map((item) => item.name), ['beta']);
  assert.equal(refreshed.scan.total, refreshed.workshops.length);
  assert.deepEqual(refreshed.scan.roots.map((item) => path.resolve(item)), [path.resolve(scanRoot)]);
  // 新车间可以立刻打开
  const beta = refreshed.workshops.find((ws) => ws.name === 'beta');
  const overview = await fetch(`${base}/api/w/${encodeURIComponent(beta.id)}/overview`);
  assert.equal(overview.status, 200);

  // 车间被移走之后，刷新也要如实反映（不把幽灵留在列表里）
  await fs.rm(path.join(scanRoot, 'beta'), { recursive: true, force: true });
  const gone = await (await fetch(`${base}/api/console?rescan=1`)).json();
  assert.equal(gone.workshops.some((ws) => ws.name === 'beta'), false);
  assert.deepEqual(gone.scan.removed.map((item) => item.name), ['beta']);
});

test('不同路径的同名车间：id 不同、各自可访问；裸 slug 有歧义时报 404 而不是乱猜', async () => {
  const { base } = await startPanel();
  const boot = await (await fetch(`${base}/api/console`)).json();
  const dups = boot.workshops.filter((ws) => ws.name === 'dup');
  assert.equal(dups.length, 2, `两条同名车间都要保留，实际：${JSON.stringify(boot.workshops.map((ws) => ws.id))}`);
  assert.notEqual(dups[0].id, dups[1].id);
  assert.deepEqual(dups.map((ws) => path.resolve(ws.path)).sort(), [dupA, dupB].sort());

  for (const ws of dups) {
    const response = await fetch(`${base}/api/w/${encodeURIComponent(ws.id)}/overview`);
    assert.equal(response.status, 200, `${ws.id} 应该能打开`);
    const data = await response.json();
    assert.equal(path.resolve(data.workshop.path), path.resolve(ws.path), 'id 必须指向它自己那个目录');
  }

  const ambiguous = await fetch(`${base}/api/w/dup/overview`);
  assert.equal(ambiguous.status, 404);
  assert.match((await ambiguous.json()).error, /同名车间/);

  const missing = await fetch(`${base}/api/w/不存在的车间/overview`);
  assert.equal(missing.status, 404);
});

test('唯一名字的车间仍可用短 id 访问（旧链接不失效）', async () => {
  const { base } = await startPanel();
  const viaSlug = await fetch(`${base}/api/w/alpha/overview`);
  assert.equal(viaSlug.status, 200);
  const data = await viaSlug.json();
  assert.equal(path.resolve(data.workshop.path), path.resolve(alpha));
});

test('--workshop 单车间模式：刷新也不扩成全部（只看指定的那个）', async () => {
  const port = 18400 + Math.floor(Math.random() * 500);
  const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'panel.mjs'), '--workshop', alpha, '--port', String(port)], {
    env: { ...process.env, MY_WORKSHOP_SCAN_ROOTS: scanRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try { if ((await fetch(`${base}/api/console`)).ok) break; } catch { /* 还没起来 */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const boot = await (await fetch(`${base}/api/console`)).json();
  assert.equal(boot.workshops.length, 1, `单车间模式只列一个，实际：${boot.workshops.length}`);
  assert.equal(boot.scan.single, true);
  const after = await (await fetch(`${base}/api/console?recover=1&rescan=1`)).json();
  assert.equal(after.workshops.length, 1, '刷新也不能扩成全部');
  assert.equal(after.workshops[0].name, 'alpha');
});
