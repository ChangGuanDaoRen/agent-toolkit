#!/usr/bin/env node
// 交互体验回归（在 ui-smoke 之外）：工作区刷新发现、同名工作区、取消提示、
// 长输入折叠、新建工作流校验提示、窄屏可用性。
// 全部用真面板 + 真浏览器（无头 Edge/Chrome），不依赖真实模型。
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, launchBrowser, openPage } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-ux-'));
const root = path.join(temp, 'roots');
await fs.mkdir(root, { recursive: true });

let failed = 0;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? '通过' : '失败'}  ${label}${detail ? `：${detail}` : ''}`);
  if (!ok) failed += 1;
};
const note = (ok, label, detail) => check(ok, label, detail);

async function makeWorkshop(dir, programs = {}) {
  await fs.mkdir(path.join(dir, '.my-workshop', 'runs'), { recursive: true });
  for (const [id, steps] of Object.entries(programs)) {
    const at = path.join(dir, 'programs', id);
    await fs.mkdir(at, { recursive: true });
    await fs.writeFile(path.join(at, 'manifest.json'), JSON.stringify({ id, title: id }), 'utf8');
    await fs.writeFile(path.join(at, 'program.json'), JSON.stringify({ steps }), 'utf8');
  }
  return dir;
}

const longId = 'a-very-long-program-name-without-any-space-0123456789-abcdefghij-lmno';
const alpha = await makeWorkshop(path.join(root, 'alpha'), {
  // 长工作流名 + 长错误：窄屏最容易在这里撑破布局
  [longId]: [
    { id: 'read-it', capability: 'read-file', input: { path: '$input.from' } },
  ],
  echo: [
    { id: 'w', capability: 'write-file', input: { path: 'out.txt', base64: 'aGVsbG8=' } },
  ],
  // 慢工作流：map 200 个元素、并发 1 逐个落盘，用来在跑的过程中点停止
  slow: [
    {
      id: 'loop', capability: 'write-file', concurrency: 1,
      map: { over: '$input.items' },
      input: { path: '$item.name', base64: 'YQ==' },
    },
  ],
});
await fs.writeFile(path.join(alpha, 'seed.txt'), 'seed', 'utf8');
// 两条同名不同路径的工作区
await makeWorkshop(path.join(root, 'a', 'dup'), { one: [{ id: 'w', capability: 'write-file', input: { path: 'x.txt', base64: 'YQ==' } }] });
await makeWorkshop(path.join(root, 'b', 'dup'), { two: [{ id: 'w', capability: 'write-file', input: { path: 'y.txt', base64: 'Yg==' } }] });

const port = await freePort();
const panel = spawn(process.execPath, [path.join(REPO, 'src', 'panel.mjs'), '--port', String(port)], {
  env: { ...process.env, MY_WORKSHOP_SCAN_ROOTS: root },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let panelErr = '';
panel.stderr.on('data', (chunk) => { panelErr += chunk; });

const base = `http://127.0.0.1:${port}`;
const getJson = async (p) => (await fetch(`${base}${p}`)).json();
const postJson = async (p, body) => {
  const response = await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: response.status, data: await response.json().catch(() => null) };
};

let browser = null;
try {
  let ready = false;
  for (let i = 0; i < 120; i += 1) {
    try { if ((await fetch(`${base}/api/console`)).ok) { ready = true; break; } } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready) throw new Error(`面板没起来：${panelErr.slice(-400)}`);

  /* ---------- 1) 刷新能发现运行期间新建的工作区 ---------- */
  browser = await launchBrowser({ timeoutMs: 15000 });
  const consolePage = await openPage(browser, `${base}/`, { timeoutMs: 15000 });
  const booted = await consolePage.evaluate(`(async () => {
    if (document.querySelector('#consolePage')?.hidden !== false) {
      try { await import('/assets/panel.js'); } catch (e) { return 'import failed: ' + e.message; }
    }
    for (let i = 0; i < 100; i += 1) {
      if (document.querySelectorAll('.member-card').length) return 'ready';
      await new Promise((r) => setTimeout(r, 120));
    }
    return 'no cards';
  })()`);
  check(booted === 'ready', '控制台加载出工作区卡片', String(booted));
  // 扫描范围要如实显示：API 报的 depth 与页面上写的一致（默认 3，改环境变量也要跟着变）
  const runtimeNote = await consolePage.evaluate(`document.querySelector('#runtime .note')?.textContent ?? ''`);
  const apiScan = await getJson('/api/console');
  check(runtimeNote.includes(`往下 ${apiScan.scan.depth} 层`), '页面显示真实扫描深度', `${runtimeNote} vs depth=${apiScan.scan.depth}`);
  const before = await consolePage.evaluate(`[...document.querySelectorAll('.member-card')].map((n) => n.dataset.ws)`);
  check(Array.isArray(before) && before.includes('alpha'), '启动时看到 alpha', JSON.stringify(before));

  await makeWorkshop(path.join(root, 'beta'), { ping: [{ id: 'w', capability: 'write-file', input: { path: 'b.txt', base64: 'Yg==' } }] });
  const stillOld = await consolePage.evaluate(`[...document.querySelectorAll('.member-card')].map((n) => n.dataset.ws)`);
  check(!stillOld.includes('beta'), '不刷新时新工作区还没出现（说明刷新确实在做事）', JSON.stringify(stillOld));

  const refreshed = await consolePage.evaluate(`(async () => {
    document.querySelector('#consoleRefresh').click();
    for (let i = 0; i < 120; i += 1) {
      const ids = [...document.querySelectorAll('.member-card')].map((n) => n.dataset.ws);
      if (ids.includes('beta')) return { ids, toast: document.querySelector('#toast')?.textContent ?? '' };
      await new Promise((r) => setTimeout(r, 120));
    }
    return { ids: [...document.querySelectorAll('.member-card')].map((n) => n.dataset.ws), toast: document.querySelector('#toast')?.textContent ?? '' };
  })()`);
  check(refreshed.ids.includes('beta'), '点刷新后新工作区出现', JSON.stringify(refreshed.ids));
  check(/新增/.test(refreshed.toast) && /beta/.test(refreshed.toast), '刷新给出「新增了什么」的反馈', refreshed.toast);

  /* ---------- 2) 同名工作区：两个都能访问，不静默去重 ---------- */
  const cards = await consolePage.evaluate(`[...document.querySelectorAll('.member-card')].map((n) => ({ id: n.dataset.ws, path: n.querySelector('.path')?.textContent ?? '' }))`);
  const dups = cards.filter((card) => /dup/.test(card.id));
  check(dups.length === 2, '两个同名（dup）工作区都列出来', JSON.stringify(dups.map((d) => d.id)));
  check(new Set(dups.map((d) => d.id)).size === 2, '同名工作区 id 不同', JSON.stringify(dups.map((d) => d.id)));
  for (const dup of dups) {
    const ok = (await fetch(`${base}/api/w/${encodeURIComponent(dup.id)}/overview`)).ok;
    check(ok, `同名工作区可访问：${dup.id}`, dup.path);
  }
  const ambiguous = await fetch(`${base}/api/w/dup/overview`);
  check(ambiguous.status === 404, '歧义的裸 slug 不被乱猜（404）', String(ambiguous.status));

  /* ---------- 3) 搜索仍然能搜到同名工作区 ---------- */
  const searched = await consolePage.evaluate(`(async () => {
    const box = document.querySelector('#search');
    box.value = 'dup';
    box.dispatchEvent(new Event('input'));
    await new Promise((r) => setTimeout(r, 120));
    return [...document.querySelectorAll('#searchHits .search-hit')].map((n) => n.textContent);
  })()`);
  check(searched.length >= 2, '搜索 dup 命中两条同名工作区', JSON.stringify(searched.slice(0, 3)));

  /* ---------- 4) 长输入在历史里默认折叠 ---------- */
  const longText = '长'.repeat(1200);
  const started = await postJson(`/api/w/alpha/run`, { program: 'echo', input: { note: longText } });
  check(started.status === 200 && started.data?.runId, '能启动一次带长输入的运行', JSON.stringify(started.data));
  const runId = started.data.runId;
  const wsPage = await openPage(browser, `${base}/w/alpha/p/echo`, { timeoutMs: 15000 });
  const bubble = await wsPage.evaluate(`(async () => {
    if (document.querySelector('#framePage')?.hidden !== false) { try { await import('/assets/panel.js'); } catch (e) { return { error: e.message }; } }
    for (let i = 0; i < 150; i += 1) {
      const node = document.querySelector('.u-bubble');
      if (node && node.textContent.includes('note')) {
        const box = node.getBoundingClientRect();
        return {
          height: Math.round(box.height),
          hasToggle: [...node.querySelectorAll('button')].some((b) => b.textContent.includes('查看完整输入')),
          text: node.textContent.slice(0, 120),
        };
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    return { height: -1 };
  })()`);
  check(bubble.height >= 0 && bubble.height < 150, '长输入默认折叠（气泡不超过 150px）', `height=${bubble.height}`);
  check(bubble.hasToggle === true, '长输入提供「查看完整输入」', String(bubble.hasToggle));
  check(/共 1200 字/.test(bubble.text ?? ''), '摘要里给出字数', String(bubble.text));
  const expanded = await wsPage.evaluate(`(async () => {
    const node = document.querySelector('.u-bubble');
    const btn = [...node.querySelectorAll('button')].find((b) => b.textContent.includes('查看完整输入'));
    if (!btn) return { ok: false };
    btn.click();
    await new Promise((r) => setTimeout(r, 120));
    const after = document.querySelector('.u-bubble');
    return { ok: after.textContent.length > 1000, height: Math.round(after.getBoundingClientRect().height) };
  })()`);
  check(expanded.ok === true, '展开后能看到完整输入', JSON.stringify(expanded));

  /* ---------- 5) 取消提示与真实状态一致 ---------- */
  const slow = await postJson(`/api/w/alpha/run`, {
    program: 'slow',
    input: { items: Array.from({ length: 4000 }, (_, index) => ({ name: `f/${index}.txt` })) },
  });
  check(slow.status === 200 && slow.data?.runId, '慢工作流启动（用来在运行中点停止）', JSON.stringify(slow.data));
  const slowRun = slow.data.runId;
  const cancelToast = await (async () => {
    const page = await openPage(browser, `${base}/w/alpha/p/slow`, { timeoutMs: 15000 });
    const out = await page.evaluate(`(async () => {
      if (document.querySelector('#framePage')?.hidden !== false) { try { await import('/assets/panel.js'); } catch (e) { return { error: e.message }; } }
      for (let i = 0; i < 150; i += 1) {
        const stop = document.querySelector('#stopBtn');
        if (stop) {
          stop.click();
          for (let j = 0; j < 100; j += 1) {
            const text = document.querySelector('#toast')?.textContent ?? '';
            if (text.includes('停止')) return { toast: text };
            await new Promise((r) => setTimeout(r, 100));
          }
          return { toast: document.querySelector('#toast')?.textContent ?? '' };
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return { toast: '(没有出现停止键)' };
    })()`);
    await page.close();
    return out;
  })();
  check(/^(已停止|已请求停止，正在收尾|这条运行已经结束)/.test(cancelToast.toast ?? ''),
    '停止提示按真实结果说话', String(cancelToast.toast));
  check(!/^已请求停止$/.test(cancelToast.toast ?? ''), '不再笼统地说「已请求停止」', String(cancelToast.toast));
  const cancelApi = await postJson(`/api/w/alpha/cancel`, { runId: slowRun });
  check(cancelApi.data?.cancelRequested === true || cancelApi.data?.cancelled === true,
    '取消接口返回取消请求已生效', JSON.stringify(cancelApi.data));
  // 等它真的停下，别把残留运行留给后面的用例
  for (let i = 0; i < 100; i += 1) {
    const state = await getJson(`/api/w/alpha/run/${slowRun}`);
    const status = state.summary?.status;
    if (status && status !== 'running' && status !== 'pending' && status !== 'cancelling') break;
    await new Promise((r) => setTimeout(r, 200));
  }

  /* ---------- 6) 新建工作流：说明与校验提示 ---------- */
  const modal = await wsPage.evaluate(`(async () => {
    document.querySelector('.side-add')?.click();
    await new Promise((r) => setTimeout(r, 120));
    const box = document.querySelector('.modal-box');
    if (!box) return { ok: false };
    const labels = [...box.querySelectorAll('.modal-field > span')].map((n) => n.textContent);
    const area = box.querySelectorAll('textarea')[0];
    area.value = '[{"id":"x"}]';
    const create = [...box.querySelectorAll('.modal-foot button')].find((b) => b.textContent === '创建');
    create.click();
    await new Promise((r) => setTimeout(r, 200));
    const err = document.querySelector('.modal-box .errbox');
    return {
      ok: true,
      labels,
      stillOpen: !!document.querySelector('.modal-box'),
      errorText: err ? err.textContent.slice(0, 160) : '',
      hidden: err ? err.classList.contains('hidden') : true,
    };
  })()`);
  check(modal.ok === true, '打开新建工作流弹窗', String(modal.ok));
  check((modal.labels ?? []).some((label) => /保存时自动校验/.test(label)), '弹窗说明写成「保存时自动校验」', JSON.stringify(modal.labels));
  check(modal.stillOpen === true && modal.hidden === false, '缺 capability 时弹窗不关、就地报错', String(modal.errorText));
  check(/steps\[0\]/.test(modal.errorText ?? '') && /capability/.test(modal.errorText ?? ''), '报错指出具体哪一步、缺什么', String(modal.errorText));
  // 填了一半就点遮罩：默认拦一下（confirm 返回 false 时不该关）
  const guardCheck = await wsPage.evaluate(`(async () => {
    const box = document.querySelector('.modal-box');
    const idField = box?.querySelector('input');
    if (!idField) return { ok: false };
    idField.value = '半截工作流';
    window.confirm = () => false;
    document.querySelector('.modal-mask').click();
    await new Promise((r) => setTimeout(r, 80));
    const stillOpen = !!document.querySelector('.modal-box');
    window.confirm = () => true;
    document.querySelector('.modal-mask').click();
    await new Promise((r) => setTimeout(r, 80));
    return { ok: true, stillOpen, closedAfterConfirm: !document.querySelector('.modal-box') };
  })()`);
  check(guardCheck.ok === true && guardCheck.stillOpen === true, '填了一半误点遮罩：先问一句，不直接清空', JSON.stringify(guardCheck));
  check(guardCheck.closedAfterConfirm === true, '确认之后才关掉', JSON.stringify(guardCheck));
  await wsPage.evaluate(`document.querySelector('.modal-mask')?.remove()`);

  /* ---------- 6.5) 长工作流名 / 长错误 / 长路径：不撑破布局 ---------- */
  {
    const longPath = path.join(alpha, `${'very-long-directory-name-'.repeat(3)}missing.txt`);
    const started2 = await postJson(`/api/w/alpha/run`, { program: longId, input: { from: longPath } });
    check(started2.status === 200, '长名字工作流能启动', JSON.stringify(started2.data));
    const longRun = started2.data?.runId;
    for (let i = 0; i < 100; i += 1) {
      const state = await getJson(`/api/w/alpha/run/${longRun}`);
      const status = state.summary?.status;
      if (status && status !== 'running' && status !== 'pending') break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const page = await openPage(browser, `${base}/w/alpha/p/${longId}`, { timeoutMs: 15000 });
    await page.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: false });
    const metrics = await page.evaluate(`(async () => {
      if (document.querySelector('#framePage')?.hidden !== false) { try { await import('/assets/panel.js'); } catch (e) { /* 已加载 */ } }
      for (let i = 0; i < 120; i += 1) {
        if (document.querySelector('#runBtn')) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      await new Promise((r) => setTimeout(r, 400));
      const doc = document.documentElement;
      const offenders = [...document.querySelectorAll('body *')]
        .filter((node) => node.getBoundingClientRect().right > innerWidth + 1)
        .slice(0, 5)
        .map((node) => node.tagName + '.' + String(node.className).split(' ')[0]);
      return { overflow: doc.scrollWidth - doc.clientWidth, offenders };
    })()`);
    check(metrics.overflow <= 1, '320px 长工作流名/长错误不撑出横向滚动', `溢出 ${metrics.overflow}px ${JSON.stringify(metrics.offenders)}`);
    await page.send('Emulation.clearDeviceMetricsOverride');
    await page.close();
  }

  /* ---------- 7) 窄屏：主要操作可达、无横向滚动 ---------- */
  for (const [width, height, label] of [[320, 640, '320px'], [375, 700, '375px'], [768, 900, '768px']]) {
    await consolePage.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await new Promise((r) => setTimeout(r, 400));
    const metrics = await consolePage.evaluate(`(async () => {
      for (let i = 0; i < 80; i += 1) {
        if (document.querySelectorAll('.member-card').length) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      const doc = document.documentElement;
      const search = document.querySelector('#search')?.getBoundingClientRect();
      const refresh = document.querySelector('#consoleRefresh')?.getBoundingClientRect();
      return {
        overflow: doc.scrollWidth - doc.clientWidth,
        searchIn: search ? search.right <= innerWidth + 1 && search.left >= -1 : false,
        refreshIn: refresh ? refresh.right <= innerWidth + 1 : false,
        cards: document.querySelectorAll('.member-card').length,
      };
    })()`);
    check(metrics.overflow <= 1, `${label} 控制台没有横向溢出`, `溢出 ${metrics.overflow}px`);
    check(metrics.searchIn && metrics.refreshIn, `${label} 搜索框与刷新键都在屏幕内`, JSON.stringify(metrics));

    // 工作区页：输入区与运行键、侧栏抽屉
    const narrowPage = await openPage(browser, `${base}/w/alpha/p/echo`, { timeoutMs: 15000 });
    await narrowPage.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await narrowPage.evaluate(`(async () => {
      if (document.querySelector('#framePage')?.hidden !== false) { try { await import('/assets/panel.js'); } catch (e) { /* 已加载 */ } }
      for (let i = 0; i < 100; i += 1) { if (document.querySelector('#runBtn')) return true; await new Promise((r) => setTimeout(r, 120)); }
      return false;
    })()`);
    const frame = await narrowPage.evaluate(`(async () => {
      const doc = document.documentElement;
      const run = document.querySelector('#runBtn')?.getBoundingClientRect();
      const head = document.querySelector('.head')?.getBoundingClientRect();
      const toggle = document.querySelector('.menu-btn');
      let drawer = null;
      if (toggle) {
        toggle.click();
        await new Promise((r) => setTimeout(r, 200));
        const side = document.querySelector('#side');
        drawer = side ? { open: side.classList.contains('drawer'), width: Math.round(side.getBoundingClientRect().width), inView: side.getBoundingClientRect().left >= -1 } : null;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        await new Promise((r) => setTimeout(r, 200));
        drawer.closedByEsc = !document.querySelector('#side')?.classList.contains('drawer');
      }
      return {
        overflow: doc.scrollWidth - doc.clientWidth,
        runIn: run ? run.right <= innerWidth + 1 && run.bottom <= innerHeight + 1 : false,
        headIn: head ? head.right <= innerWidth + 1 : false,
        drawer,
      };
    })()`);
    check(frame.overflow <= 1, `${label} 工作区页没有横向溢出`, `溢出 ${frame.overflow}px`);
    check(frame.runIn === true, `${label} 运行键在屏幕内`, JSON.stringify({ runIn: frame.runIn }));
    check(frame.drawer === null || (frame.drawer.open === true && frame.drawer.closedByEsc === true), `${label} 侧栏抽屉能开能关`, JSON.stringify(frame.drawer));
    await narrowPage.close();
  }
  await consolePage.send('Emulation.clearDeviceMetricsOverride');
  await consolePage.close();
} catch (error) {
  console.error(`交互回归失败：${error.message}`);
  failed += 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  panel.kill();
  await fs.rm(temp, { recursive: true, force: true }).catch(() => {});
}
if (failed) process.exitCode = 1;
