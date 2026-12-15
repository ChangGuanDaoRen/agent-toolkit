#!/usr/bin/env node
// agent-toolkit 的 MCP Server（stdio，官方 @modelcontextprotocol/server v2）。
// 对外暴露：统一 Capability 直接调用（capability_list / capability_get / capability_invoke）
// 与 Workflow 系列工具（workflow_* 以及旧名 list / run_program / run_inline / inspect / result /
// cancel / recover / resume / wait / status / compare / stats / validate_program / acceptance）。
//
// 与 CLI 同样的隔离约定：一个工作区＝一个进程。
//   node src/mcp.mjs --workshop <工作区目录>
// 先定环境变量，再动态加载 service（程序根与数据根在模块加载时读取）。
import { createToolkitRuntime } from './core/runtime.mjs';
import { getEnv } from './core/env.mjs';

function takeWorkspace(argv) {
  for (const name of ['--workspace', '--workshop']) {
    const at = argv.indexOf(name);
    if (at >= 0) {
      const value = argv[at + 1];
      if (!value) throw new Error(`${name} 后面要跟一个目录`);
      return value;
    }
  }
  return null;
}

const workspaceArg = takeWorkspace(process.argv.slice(2));

// 与 CLI / Panel / Worker 共用同一套 Runtime 初始化：先连 enabled 的 MCP Server 并注册远程能力，
// 再加载 Workflow（引用 mcp.* 的文件型 Workflow 才能解析）。初始化失败不拦本地能力启动。
const runtime = await createToolkitRuntime({
  workspace: workspaceArg ?? undefined,
  mcp: { connect: true },
  workflows: { enabled: true },
  log: (line) => process.stderr.write(`${line}\n`),
});
const service = runtime.service;
if (runtime.mcpError) {
  process.stderr.write(`[mcp-client] 初始化失败（不影响本地能力）: ${runtime.mcpError}\n`);
}

const { createToolkitServer } = await import('./mcp/server/create.mjs');
const { StdioServerTransport } = await import('@modelcontextprotocol/server/stdio');

const server = createToolkitServer({ service });
// v2 stdio 默认单条消息上限 10MB；工作流内联输入（长文本/批量数组）很容易超过，放宽到 64MB。
const maxBufferSize = Number(getEnv('STDIO_MAX_BUFFER_BYTES')) > 0 ? Number(getEnv('STDIO_MAX_BUFFER_BYTES')) : 64 * 1024 * 1024;
const transport = new StdioServerTransport(undefined, undefined, { maxBufferSize });
await server.connect(transport);
process.on('SIGTERM', () => { runtime.close().finally(() => process.exit(0)); });
process.on('SIGINT', () => { runtime.close().finally(() => process.exit(0)); });
