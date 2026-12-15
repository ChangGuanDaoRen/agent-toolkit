#!/usr/bin/env node
// 界面冒烟：临时工作区 + 面板 + 无头 Edge（CDP 抓渲染后的文字），断言执行前预览在。
// 不需要真实模型、不写用户数据；改面板后先跑这个再谈「完成」。任何一步超时都算失败。
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, launchBrowser, openPage } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-ui-'));
const workshop = path.join(temp, 'ui-shop');
await fs.mkdir(path.join(workshop, 'programs', 'smoke'), { recursive: true });
await fs.writeFile(path.join(workshop, 'programs', 'smoke', 'manifest.json'), JSON.stringify({ id: 'smoke', title: '冒烟工作流' }), 'utf8');
await fs.writeFile(path.join(workshop, 'programs', 'smoke', 'program.json'), JSON.stringify({
  steps: [
    { id: 'r', capability: 'read-file', input: { path: '$input.from' } },
    { id: 'w', capability: 'write-file', input: { path: '$input.to', base64: '$steps.r.output.base64' } },
  ],
}), 'utf8');

const port = await freePort();
const panel = spawn(process.execPath, [path.join(REPO, 'src', 'panel.mjs'), '--workshop', workshop, '--port', String(port)], {
  env: { ...process.env, MY_WORKSHOP_DATA_DIR: path.join(workshop, '.my-workshop') },
  stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
});
let panelErr = '';
panel.stderr.on('data', (chunk) => { panelErr += chunk; });

let browser = null;
let failed = false;
try {
  let ready = false;
  for (let i = 0; i < 120; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/workshops`);
      if (response.ok) { ready = true; break; }
    } catch { /* 还没起来 */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!ready) throw new Error(`面板没起来：${panelErr.slice(-400)}`);

  const boot = await (await fetch(`http://127.0.0.1:${port}/api/workshops`)).json();
  const wsId = boot.workshops?.[0]?.id;
  if (!wsId) throw new Error('面板没列出工作区');
  const overviewProbe = await fetch(`http://127.0.0.1:${port}/api/w/${wsId}/overview`);
  if (!overviewProbe.ok) throw new Error(`overview 接口 ${overviewProbe.status}：${(await overviewProbe.text()).slice(0, 300)}`);

  browser = await launchBrowser({ timeoutMs: 15000 });
  const url = `http://127.0.0.1:${port}/w/ui-shop/p/smoke`;
  // 无头浏览器里 <script type=module> 有时不主动执行：显式 import 一次把入口踢起来（幂等）。
  const page = await openPage(browser, url, { timeoutMs: 15000 });
  // 无头浏览器里 <script type=module> 有时不主动执行：显式 import 一次把入口踢起来（幂等）。
  const booted = await page.evaluate(`(async () => {
    if (document.querySelector('#framePage')?.hidden !== false) {
      try { await import('/assets/panel.js'); } catch (e) { return 'import failed: ' + e.message; }
    }
    for (let i = 0; i < 100; i += 1) {
      if (document.querySelector('#framePage')?.hidden === false) return 'ready';
      await new Promise((r) => setTimeout(r, 120));
    }
    return 'still hidden';
  })()`, { timeoutMs: 15000 });
  if (booted !== 'ready') throw new Error(`页面没进入工作流页：${booted}`);
  const text = await page.evaluate(`document.querySelector('#cusage')?.textContent?.trim() ?? ''`);
  const checks = [
    ['执行前预览（步数）', '2 步'],
    ['执行前预览（写盘）', '写盘 1 步'],
  ];
  for (const [label, needle] of checks) {
    const ok = typeof text === 'string' && text.includes(needle);
    console.log(`${ok ? '通过' : '失败'}  ${label}：${ok ? '有' : '没有'}「${needle}」`);
    if (!ok) failed = true;
  }
  // 用量行只留关键数：工作流 id 与运行次数等细节收进 title；id 仍在输入区标题上
  const headPid = await page.evaluate(`document.querySelector('#inputHead .pid')?.textContent?.trim() ?? ''`);
  const usageTitle = await page.evaluate(`document.querySelector('#cusage')?.title ?? ''`);
  const idOk = headPid === 'smoke' && usageTitle.includes('smoke');
  console.log(`${idOk ? '通过' : '失败'}  工作流 id 在输入区标题与悬停说明里（head=${headPid}）`);
  if (!idOk) failed = true;
  const usageParts = (typeof text === 'string' ? text.split(' · ').filter(Boolean).length : 99);
  console.log(`${usageParts <= 4 ? '通过' : '失败'}  用量行只留关键读数（${usageParts} 段）`);
  if (usageParts > 4) failed = true;
  const runButton = await page.evaluate(`!!document.querySelector('#runBtn')`);
  console.log(`${runButton ? '通过' : '失败'}  运行键`);
  if (!runButton) failed = true;
  await page.close();
  // 预览区整体是否渲染（与上面的文字断言互补）
  const bodyPage = await openPage(browser, url, { timeoutMs: 15000 });
  const body = await bodyPage.evaluate(`(async () => {
    if (document.querySelector('#framePage')?.hidden !== false) { try { await import('/assets/panel.js'); } catch (e) { return false; } }
    for (let i = 0; i < 100; i += 1) { if (document.querySelector('#framePage')?.hidden === false) return true; await new Promise((r) => setTimeout(r, 120)); }
    return false;
  })()`);
  await bodyPage.close();
  console.log(`${body ? '通过' : '失败'}  预览区整体渲染`);
  if (!body) failed = true;
} catch (error) {
  console.error(`冒烟失败：${error.message}`);
  failed = true;
} finally {
  if (browser) await browser.close().catch(() => {});
  panel.kill();
  await fs.rm(temp, { recursive: true, force: true }).catch(() => {});
}
if (failed) process.exitCode = 1;
