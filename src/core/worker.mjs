#!/usr/bin/env node
// 每 run 一个独立进程：工作流不再跑在 MCP / 面板 / 内核进程里。
//
// 为什么要有它：以前 run_inline 直接在当前进程执行工作流，Agent 关掉 MCP 子进程、
// 内核回收宿主进程、面板重启，都会把正在跑的工作流一起带走，只剩一份事后补的 abandoned 摘要。
// 现在父进程只做三件事：建 run 目录、写 spec、spawn（detached + unref + stdio ignore）拿 runId；
// 工作流本体在这个进程里跑。父进程退出、重启、断连都不影响它；
// 别的进程凭 runId 读盘查状态、等结果、发取消。
//
// 用法（由 runner.startRun 调起，不要手工带参数跑）：
//   node src/core/worker.mjs <run 目录>
import { getEnv } from './env.mjs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const runDir = process.argv[2];
if (!runDir) {
  console.error('用法: node src/core/worker.mjs <run 目录>');
  process.exit(2);
}
const absolute = path.resolve(runDir);
const logsDir = path.join(absolute, 'logs');
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'abandoned']);

// crash 摘要只写一份：uncaughtException 与 unhandledRejection 可能前后脚触发，
// 两个都去写就会互相覆盖（后写的盖掉先写的，真正的原因反而丢了）。
let crashWritten = null;

async function existingTerminalSummary() {
  try {
    const parsed = JSON.parse(await fsp.readFile(path.join(logsDir, 'summary.json'), 'utf8'));
    return TERMINAL.has(parsed?.status) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeCrashSummary(message) {
  if (crashWritten) return crashWritten;
  crashWritten = (async () => {
    const now = new Date();
    const summary = {
      runId: path.basename(absolute),
      status: 'failed',
      crash: String(message ?? 'WORKER_BOOT_FAILED'),
      startedAt: now.toISOString(),
      endedAt: now.toISOString(),
      steps: [],
    };
    let temp = null;
    try {
      await fsp.mkdir(logsDir, { recursive: true });
      // 已经有一份正常收尾的摘要（跑完之后才崩的）就不要覆盖它：
      // 那种情况下真正的结果比「进程崩了」更有价值，改写到单独文件里留证。
      const existing = await existingTerminalSummary();
      const target = existing
        ? path.join(logsDir, `crash-${process.pid}-${now.getTime()}.json`)
        : path.join(logsDir, 'summary.json');
      temp = path.join(logsDir, `.summary.${process.pid}.${now.getTime()}.tmp`);
      await fsp.writeFile(temp, JSON.stringify(summary, null, 2), 'utf8');
      await fsp.rename(temp, target);
      temp = null;
    } catch (error) {
      // 连摘要都写不下去（盘满 / 目录被删 / 只读）：只剩退出码与 stderr。
      // 不声称「留下了原因」——这种属于不可恢复中断，调用方按「进程没了、没摘要」补 abandoned。
      console.error(`[worker] 写 crash 摘要失败：${error?.code ?? ''} ${error?.message ?? error}`);
    } finally {
      // 不能留下认不出来的 .tmp：写失败 / rename 失败都要清掉自己那份
      if (temp) await fsp.rm(temp, { force: true }).catch(() => {});
    }
    return summary;
  })();
  return crashWritten;
}

let runtime = null;
try {
  // 未捕获的异步异常与未处理的 Promise 拒绝：以前这些直接把进程带走，summary 一字不写，
  // 调用方只能等到 recoverRuns 补一份 abandoned，看不到「怎么死的」。
  // 先写一份带原因的 crash 摘要，再让进程按非零码退出。
  // 注意：SIGKILL / 断电 / 宿主被整体清场时，这些处理器根本来不及跑——那种情况只能靠
  // recoverRuns 补「进程没了」，不会有一份写着原因的 crash 摘要，这是能力边界，不假装能保证。
  process.on('uncaughtException', (error) => {
    writeCrashSummary(`WORKER_UNCAUGHT:${error?.message ?? error}`).finally(() => process.exit(1));
  });
  process.on('unhandledRejection', (reason) => {
    writeCrashSummary(`WORKER_UNHANDLED:${reason?.message ?? reason}`).finally(() => process.exit(1));
  });
  // 测试或扩展用的附加能力模块（可选）：只影响这一个 worker 进程（必须在 Workflow 重载前注册）
  const extra = getEnv('CAPABILITIES_MODULE');
  // Windows 上 import 绝对路径会报 ERR_UNSUPPORTED_ESM_URL_SCHEME（'c:' 不是支持的 scheme），
  // 必须转成 file:// URL。以前这条路只在 POSIX 上能用，Windows 上等于「配了也不生效」。
  if (extra) await import(pathToFileURL(path.resolve(extra)).href);
  // Worker 自己重建运行环境：读当前工作区的 mcp-servers.json、连 enabled 的 MCP Server、
  // 注册 mcp.* 远程能力、重载 Workflow（引用 mcp.* 的文件型 Workflow 才能解析）。
  // 凭据从环境变量读，不写进 spec.json / run.json / Workflow JSON。
  const { createToolkitRuntime } = await import('./runtime.mjs');
  runtime = await createToolkitRuntime({
    mcp: { enabled: getEnv('NO_MCP') !== '1', connect: true },
    workflows: { enabled: true },
    log: (line) => process.stderr.write(`${line}\n`),
  });
  const runner = await import('./runner.mjs');
  await runner.executeRunDir(absolute);
  process.exitCode = 0;
} catch (error) {
  await writeCrashSummary(`WORKER_CRASH:${error?.message ?? error}`);
  process.exitCode = 1;
} finally {
  // Worker 自己管理的 MCP Client 在退出前关闭，不留下 MCP 子进程
  if (runtime) await runtime.close().catch(() => {});
  // detached 进程没有父进程等它；显式退出，别被残留句柄挂住
  setImmediate(() => process.exit(process.exitCode ?? 0));
}
