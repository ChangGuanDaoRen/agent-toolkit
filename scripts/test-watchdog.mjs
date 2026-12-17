#!/usr/bin/env node
// Windows 测试看门狗：单测试超时由 node --test-timeout 保证；整轮超时由本脚本兜底。
// 超时/挂起时打印最近输出（含当前测试名）并终止进程树，避免 CI 6 小时挂死。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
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
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  process.stderr.write(`\n[test-watchdog] 超过 ${Math.round(overallMs / 1000)}s 未结束，打印最近输出并终止进程树：\n${tail}\n`);
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else child.kill('SIGKILL');
  } catch { /* ignore */ }
}, overallMs);
timer.unref?.();
child.once('exit', (code, signal) => {
  clearTimeout(timer);
  if (timedOut) process.exit(124);
  if (signal) { process.stderr.write(`[test-watchdog] 测试进程被信号终止：${signal}\n`); process.exit(1); }
  process.exit(code ?? 1);
});
