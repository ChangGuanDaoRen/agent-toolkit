#!/usr/bin/env node
// agent-toolkit 的 MCP Server（stdio，官方 @modelcontextprotocol/sdk）。
// 对外暴露：统一 Capability 直接调用（capability_list / capability_get / capability_invoke）
// 与 Workflow 系列工具（workflow_* 以及旧名 list / run_program / run_inline / inspect / result /
// cancel / recover / resume / wait / status / compare / stats / validate_program / acceptance）。
//
// 与 CLI 同样的隔离约定：一个工作区＝一个进程。
//   node src/mcp.mjs --workshop <工作区目录>
// 先定环境变量，再动态加载 service（程序根与数据根在模块加载时读取）。
import { applyWorkspaceEnv } from './core/workspace.mjs';

function takeWorkshop(argv) {
  const at = argv.indexOf('--workshop');
  if (at < 0) return null;
  const value = argv[at + 1];
  if (!value) throw new Error('--workshop 后面要跟一个目录');
  return value;
}

const workshopRoot = takeWorkshop(process.argv.slice(2));
if (workshopRoot !== null) applyWorkspaceEnv(workshopRoot);

const service = await import('./core/service.mjs');

// 配置了外部 MCP Server（mcp-servers.json，enabled:true）时，启动即连接并把远程工具注册成
// mcp.<server>.<tool> Capability；没有配置文件就什么都不做。初始化失败不拦启动。
const noMcp = process.env.AGENT_TOOLKIT_NO_MCP === '1' || process.env.MY_WORKSHOP_NO_MCP === '1';
if (!noMcp) {
  try {
    await service.initMcp({ log: (line) => process.stderr.write(`${line}\n`) });
  } catch (err) {
    process.stderr.write(`[mcp-client] 初始化失败（不影响本地能力）: ${err?.message ?? err}\n`);
  }
}

const { createToolkitServer } = await import('./mcp/server/create.mjs');
const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');

const server = createToolkitServer({ service });
const transport = new StdioServerTransport();
await server.connect(transport);
