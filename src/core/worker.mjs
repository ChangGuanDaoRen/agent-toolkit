#!/usr/bin/env node
// 每 run 一个独立进程：工序不再跑在 MCP / 面板 / 内核进程里。
//
// 为什么要有它：以前 run_inline 直接在当前进程执行工序，Agent 关掉 MCP 子进程、
// 内核回收宿主进程、面板重启，都会把正在跑的工序一起带走，只剩一份事后补的 abandoned 摘要。
// 现在父进程只做三件事：建 run 目录、写 spec、spawn（detached + unref + stdio ignore）拿 runId；
// 工序本体在这个进程里跑。父进程退出、重启、断连都不影响它；
// 别的进程凭 runId 读盘查状态、等结果、发取消。
//
// 用法（由 runner.startRun 调起，不要手工带参数跑）：
//   node src/core/worker.mjs <run 目录>
import fsp from 'node:fs/promises';
import path from 'node:path';

const runDir = process.argv[2];
if (!runDir) {
  console.error('用法: node src/core/worker.mjs <run 目录>');
  process.exit(2);
}
const absolute = path.resolve(runDir);

// 起不来也要留个交代：没有 summary 的话，调用方只能等 recoverRuns 补 abandoned，
// 拿不到「为什么没跑起来」。
async function writeCrashSummary(message) {
  const logsDir = path.join(absolute, 'logs');
  const now = new Date().toISOString();
  const summary = {
    runId: path.basename(absolute),
    status: 'failed',
    crash: String(message ?? 'WORKER_BOOT_FAILED'),
    startedAt: now,
    endedAt: now,
    steps: [],
  };
  try {
    await fsp.mkdir(logsDir, { recursive: true });
    const temp = path.join(logsDir, `.summary.${process.pid}.${Date.now()}.tmp`);
    await fsp.writeFile(temp, JSON.stringify(summary, null, 2), 'utf8');
    await fsp.rename(temp, path.join(logsDir, 'summary.json'));
  } catch {
    // 连摘要都写不下去（盘满 / 目录被删）：只剩退出码，调用方按「进程没了、没摘要」补 abandoned
  }
}

try {
  // 未捕获的异步异常与未处理的 Promise 拒绝：以前这些直接把进程带走，summary 一字不写，
  // 调用方只能等到 recoverRuns 补一份 abandoned，看不到「怎么死的」。
  // 先写一份带原因的 crash 摘要，再让进程按非零码退出。
  process.on('uncaughtException', (error) => {
    writeCrashSummary(`WORKER_UNCAUGHT:${error?.message ?? error}`).finally(() => process.exit(1));
  });
  process.on('unhandledRejection', (reason) => {
    writeCrashSummary(`WORKER_UNHANDLED:${reason?.message ?? reason}`).finally(() => process.exit(1));
  });
  // service.mjs 装载时会注册全部内置工人与动作（并 markStandard），
  // runner 的能力查找依赖这一层，必须先于执行导入。
  await import('./service.mjs');
  // 测试或扩展用的附加能力模块（可选）：只影响这一个 worker 进程
  const extra = process.env.MY_WORKSHOP_CAPABILITIES_MODULE;
  if (extra) await import(path.resolve(extra));
  const runner = await import('./runner.mjs');
  await runner.executeRunDir(absolute);
  process.exitCode = 0;
} catch (error) {
  await writeCrashSummary(`WORKER_CRASH:${error?.message ?? error}`);
  process.exitCode = 1;
} finally {
  // detached 进程没有父进程等它；显式退出，别被残留句柄挂住
  setImmediate(() => process.exit(process.exitCode ?? 0));
}
