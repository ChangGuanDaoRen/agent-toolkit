#!/usr/bin/env node
// Windows 测试看门狗：单测试超时由 node --test-timeout 保证；整轮超时由本脚本兜底。
// 超时/挂起时打印最近输出（含当前测试名）并终止整个进程树，等 taskkill 跑完并复核退出，避免 CI 挂死。
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

const args = process.argv.slice(2);
const overallMs = Number(process.env.TEST_WATCHDOG_MS) > 0 ? Number(process.env.TEST_WATCHDOG_MS) : 15 * 60 * 1000;
const perTestMs = process.env.TEST_TIMEOUT_MS || '180000';
const concurrency = process.env.TEST_CONCURRENCY || '4';
const child = spawn(process.execPath, ['--test', `--test-timeout=${perTestMs}`, `--test-concurrency=${concurrency}`, ...args], {
  cwd: path.resolve(import.meta.dirname, '..'),
  env: { ...process.env },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let tail = '';
const keep = (chunk) => { tail = (tail + chunk.toString()).slice(-12000); };
child.stdout.on('data', (d) => { keep(d); process.stdout.write(d); });
child.stderr.on('data', (d) => { keep(d); process.stderr.write(d); });

function processAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 结束整棵进程树，等 taskkill 跑完并复核退出；返回 { ok, status }。 */
async function killTree(pid) {
  let status = null;
  if (process.platform === 'win32') {
    const r = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000, encoding: 'utf8' });
    status = r?.status ?? null;
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && processAlive(pid)) await sleep(100);
  return { ok: !processAlive(pid), status };
}

let timedOut = false;
const timer = setTimeout(async () => {
  timedOut = true;
  process.stderr.write(`\n[test-watchdog] 超过 ${Math.round(overallMs / 1000)}s 未结束，打印最近输出并终止进程树：\n${tail}\n`);
  const killed = await killTree(child.pid);
  if (!killed.ok) {
    process.stderr.write(`[test-watchdog] taskkill 未能确认进程树退出（taskkill status=${killed.status}），2 秒后强制退出看门狗\n`);
    setTimeout(() => process.exit(124), 2000).unref?.();
  }
}, overallMs);
timer.unref?.();

child.once('exit', (code, signal) => {
  clearTimeout(timer);
  if (timedOut) process.exit(124);
  if (signal) { process.stderr.write(`[test-watchdog] 测试进程被信号终止：${signal}\n`); process.exit(1); }
  process.exit(code ?? 1);
});
