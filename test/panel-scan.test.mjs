// 面板的车间发现与身份：刷新要真的重扫；不同路径同名目录不能互相覆盖。
// 这里是后端契约，前端交互（点刷新、Toast、卡片）在 scripts/ui-ux-check.mjs 里用真浏览器验证。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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
  assert.match((await ambiguous.json()).error, /同名工作区/);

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

/* ---------------- 动态重扫后的身份重算（P1） ---------------- */

test('删掉一个重名车间后重扫：剩下那个恢复唯一 slug 访问，歧义状态不残留', async () => {
  const root2 = path.join(root, 'roots2');
  const one = await makeWorkshop(path.join(root2, 'dup'));
  const two = await makeWorkshop(path.join(root2, 'dup2', 'dup'));
  const { base } = await startPanel({ MY_WORKSHOP_SCAN_ROOTS: root2 });

  const before = await (await fetch(`${base}/api/console?recover=1&rescan=1`)).json();
  const dupIds = before.workshops.filter((ws) => ws.name === 'dup').map((ws) => ws.id);
  assert.equal(dupIds.length, 2, '两条同名车间都要在');
  assert.ok(dupIds.every((id) => id.startsWith('dup-')), `重名时都带后缀，实际：${JSON.stringify(dupIds)}`);
  // 有歧义时裸 slug 不被乱猜
  assert.equal((await fetch(`${base}/api/w/dup/overview`)).status, 404);

  // 删掉其中一条 → 剩下那条必须恢复用「dup」直接访问
  await fs.rm(two, { recursive: true, force: true });
  const after = await (await fetch(`${base}/api/console?recover=1&rescan=1`)).json();
  const left = after.workshops.filter((ws) => ws.name === 'dup');
  assert.equal(left.length, 1, JSON.stringify(after.workshops.map((ws) => ws.id)));
  assert.equal(left[0].id, 'dup', `只剩一条时应当恢复短 id，实际：${left[0].id}`);
  const viaSlug = await fetch(`${base}/api/w/dup/overview`);
  assert.equal(viaSlug.status, 200);
  assert.equal(path.resolve((await viaSlug.json()).workshop.path), path.resolve(one));

  // 再加回一个重名目录 → 歧义重新建立
  const three = await makeWorkshop(path.join(root2, 'dup3', 'dup'));
  const again = await (await fetch(`${base}/api/console?recover=1&rescan=1`)).json();
  const dupAgain = again.workshops.filter((ws) => ws.name === 'dup');
  assert.equal(dupAgain.length, 2);
  assert.ok(dupAgain.every((ws) => ws.id.startsWith('dup-')), JSON.stringify(dupAgain.map((ws) => ws.id)));
  const ambiguousNow = await fetch(`${base}/api/w/dup/overview`);
  assert.equal(ambiguousNow.status, 404);
  const ambiguousBody = await ambiguousNow.json();
  assert.match(ambiguousBody.error, /同名工作区/, '有歧义时要说「同名车间」并给出可选 id');
  for (const ws of dupAgain) assert.match(ambiguousBody.error, new RegExp(ws.id), `错误里要列出 ${ws.id}`);

  // 删光重名目录（留一条）→ 歧义不残留
  await fs.rm(three, { recursive: true, force: true });
  await fs.rm(one, { recursive: true, force: true });
  const empty = await (await fetch(`${base}/api/console?recover=1&rescan=1`)).json();
  assert.equal(empty.workshops.filter((ws) => ws.name === 'dup').length, 0);
  const gone = await fetch(`${base}/api/w/dup/overview`);
  assert.equal(gone.status, 404);
  // 歧义状态不能残留：这里必须说「没有这个工作区」，而不是「有两个同名车间」
  const goneBody = await gone.json();
  assert.match(goneBody.error, /没有这个工作区/, `删光重名目录后不该再报同名歧义：${goneBody.error}`);
  assert.doesNotMatch(goneBody.error, /同名工作区/);
});

test('workshops.json 显式 id 重复：启动明确失败并指出冲突路径', async () => {
  const listRoot = path.join(root, 'custom-list');
  const a = await makeWorkshop(path.join(listRoot, 'a'));
  const b = await makeWorkshop(path.join(listRoot, 'b'));
  const listFile = path.join(path.dirname(import.meta.dirname), 'workshops.json');
  await fs.writeFile(listFile, JSON.stringify([
    { id: 'same-id', name: 'A', path: a },
    { id: 'same-id', name: 'B', path: b },
  ]), 'utf8');
  try {
    const port = 18600 + Math.floor(Math.random() * 300);
    const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'panel.mjs'), '--port', String(port)], {
      env: { ...process.env, MY_WORKSHOP_SCAN_ROOTS: listRoot },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (chunk) => { err += chunk; });
    const code = await new Promise((resolve) => child.once('exit', resolve));
    assert.notEqual(code, 0, '冲突时应当启动失败，而不是带病运行');
    assert.match(err, /同一个 id|same-id/);
    assert.match(err, new RegExp(a.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')));
    assert.match(err, new RegExp(b.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')));
  } finally {
    await fs.rm(listFile, { force: true });
  }
});

test('显式 id 与自动生成的 id 撞车：不静默覆盖，明确失败', async () => {
  const listRoot = path.join(root, 'custom-clash');
  const auto = await makeWorkshop(path.join(listRoot, 'alpha'));
  const explicit = await makeWorkshop(path.join(listRoot, 'beta'));
  const listFile = path.join(path.dirname(import.meta.dirname), 'workshops.json');
  // alpha 会自动得到 id "alpha"；再给 beta 显式配同一个 id
  await fs.writeFile(listFile, JSON.stringify([
    { name: 'alpha', path: auto },
    { id: 'alpha', name: 'beta', path: explicit },
  ]), 'utf8');
  try {
    const port = 18700 + Math.floor(Math.random() * 300);
    const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'panel.mjs'), '--port', String(port)], {
      env: { ...process.env, MY_WORKSHOP_SCAN_ROOTS: listRoot },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (chunk) => { err += chunk; });
    const code = await new Promise((resolve) => child.once('exit', resolve));
    assert.notEqual(code, 0);
    assert.match(err, /id 冲突|alpha/);
    // 两条路径都要出现在错误里，否则人不知道该改哪一条
    assert.match(err, new RegExp(auto.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')));
    assert.match(err, new RegExp(explicit.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')));
  } finally {
    await fs.rm(listFile, { force: true });
  }
});

test('路径哈希碰撞：延长后缀直到两条车间 id 不同；实在撞不开就明确失败', async () => {
  // id 规则已经抽成纯函数，直接注入一个会撞车的 hashTag，不需要真的找到 sha256 前缀相同的目录。
  const { assignIds, WorkshopIdConflict } = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'src', 'core', 'workshop-identity.mjs')).href);
  const entries = [
    { path: 'C:/w/a/dup', name: 'dup' },
    { path: 'C:/w/b/dup', name: 'dup' },
  ];

  // 4 位时两条撞在一起，6 位开始不同 → 应当自动用 6 位
  const collidingAt4 = (dir, length) => (length <= 4 ? 'abcd' : (dir.includes('/a/') ? 'abcd12' : 'abcd34'));
  const resolved = assignIds(entries, { hashTag: collidingAt4 });
  const ids = resolved.entries.map((entry) => entry.id);
  assert.equal(new Set(ids).size, 2, `两条车间不能共用一个 id：${JSON.stringify(ids)}`);
  assert.ok(ids.every((id) => /^dup-[0-9a-f]{6}$/.test(id)), `撞车后应当延长到 6 位：${JSON.stringify(ids)}`);

  // 永远撞在一起 → 不能悄悄只留一条，必须明确失败并给出两条路径
  const alwaysSame = () => 'abcd';
  assert.throws(() => assignIds(entries, { hashTag: alwaysSame }), (error) => {
    assert.equal(error.code, 'WORKSHOP_ID_CONFLICT');
    assert.match(error.message, /冲突/);
    assert.deepEqual(error.paths.sort(), ['C:/w/a/dup', 'C:/w/b/dup']);
    return true;
  });

  // 正常哈希：两条同名车间拿到不同的 4 位后缀
  const real = assignIds([
    { path: path.join(root, 'roots', 'a', 'dup'), name: 'dup' },
    { path: path.join(root, 'roots', 'b', 'dup'), name: 'dup' },
  ]);
  const realIds = real.entries.map((entry) => entry.id);
  assert.equal(new Set(realIds).size, 2);
  assert.ok(realIds.every((id) => /^dup-[0-9a-f]{4}$/.test(id)), JSON.stringify(realIds));
  // 歧义集合与别名都来自同一份结果
  assert.equal(real.ambiguous.has('dup'), true);
  assert.equal(real.alias.has('dup'), false);
});

test('scan 返回真实扫描深度，与 MY_WORKSHOP_SCAN_DEPTH 一致', async () => {
  const deepRoot = path.join(root, 'depth-root');
  // 深度 2：root/l1/l2/target —— 从 root 往下数 2 层能到 l2，再往下就到 target 了（depth 0 是 root 自己）
  const target = path.join(deepRoot, 'l1', 'l2', 'target');
  await makeWorkshop(target);
  const { base: base2 } = await startPanel({ MY_WORKSHOP_SCAN_ROOTS: deepRoot, MY_WORKSHOP_SCAN_DEPTH: '2' });
  const scan2 = (await (await fetch(`${base2}/api/console?recover=1&rescan=1`)).json()).scan;
  assert.equal(scan2.depth, 2, `默认之外的深度要如实上报，实际：${JSON.stringify(scan2)}`);
  const names2 = (await (await fetch(`${base2}/api/console`)).json()).workshops.map((ws) => ws.name);
  assert.equal(names2.includes('target'), false, `深度 2 不该扫到 target：${JSON.stringify(names2)}`);

  const port = 18900 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'panel.mjs'), '--port', String(port)], {
    env: { ...process.env, MY_WORKSHOP_SCAN_ROOTS: deepRoot, MY_WORKSHOP_SCAN_DEPTH: '3' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  const base3 = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try { if ((await fetch(`${base3}/api/console`)).ok) break; } catch { /* 还没起来 */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const scan3 = (await (await fetch(`${base3}/api/console?recover=1&rescan=1`)).json()).scan;
  assert.equal(scan3.depth, 3);
  const names3 = (await (await fetch(`${base3}/api/console`)).json()).workshops.map((ws) => ws.name);
  assert.equal(names3.includes('target'), true, `深度 3 应当扫到 target：${JSON.stringify(names3)}`);
});
