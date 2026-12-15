// 显式 Runtime 初始化（2026-12-15 第二轮）。
//
// 统一初始化顺序（CLI / MCP Server / Panel / Worker 共用）：
//   1. Resolve workspace（--workspace / AGENT_TOOLKIT_WORKSPACE_DIR，旧名兼容）
//   2. Load local configuration（模型配置在能力调用时按 ctx/config 读取）
//   3. Register native / llm capabilities（service.mjs 模块加载时完成，纯内存注册无 I/O 副作用）
//   4. Initialize MCP Client Manager
//   5. Connect enabled MCP servers（lazy 模式下按需）
//   6. Register remote MCP capabilities
//   7. Load Workflow definitions（reloadPrograms：MCP 能力注册后重载，引用 mcp.* 的 Workflow 才能解析）
//   8. Validate Workflow references（reloadPrograms 的 errors 里返回不可用的 Workflow 与原因）
//
// 不使用模块 import 时的顶层副作用去连网络或读磁盘工作流：调用方显式 createToolkitRuntime。
import { getEnv } from './env.mjs';
import { applyWorkspaceEnv, dataRootOf, workflowsDirOf } from './workspace.mjs';

function defaultLog(line) {
  try {
    process.stderr.write(`${line}\n`);
  } catch {
    /* ignore */
  }
}

export async function createToolkitRuntime(options = {}) {
  const {
    workspace = getEnv('WORKSPACE_DIR') ?? getEnv('WORKSHOP_DIR') ?? null,
    mcp = {},
    workflows = {},
    log = defaultLog,
  } = options;

  if (workspace) applyWorkspaceEnv(workspace);

  const service = await import('./service.mjs');
  const mcpEnabled = mcp.enabled !== false && getEnv('NO_MCP') !== '1';
  let manager = null;
  let mcpError = null;
  let mcpConnected = false;

  const allowPrivateNetwork = mcp.allowPrivateNetwork === true || getEnv('MCP_ALLOW_PRIVATE_NETWORK') === '1';
  const allowInsecureHttp = mcp.allowInsecureHttp === true || getEnv('MCP_ALLOW_INSECURE_HTTP') === '1';

  async function ensureMcp() {
    if (!mcpEnabled) return null;
    if (!manager) {
      try {
        manager = await service.initMcp({
          connect: false,
          ...(mcp.config ? { config: mcp.config } : {}),
          ...(mcp.configPath ? { configPath: mcp.configPath } : {}),
          ...(allowPrivateNetwork ? { allowPrivateNetwork: true } : {}),
          ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
          ...(mcp.allowedHosts ? { allowedHosts: mcp.allowedHosts } : {}),
          ...(mcp.timeoutMs ? { timeoutMs: mcp.timeoutMs } : {}),
          log,
        });
      } catch (error) {
        mcpError = String(error?.message ?? error);
        throw error;
      }
    }
    if (!mcpConnected && mcp.connect !== false) {
      const results = await manager.connectAll();
      mcpConnected = true;
      const failed = results.filter((item) => item.status === 'error');
      if (failed.length > 0) log(`[runtime] MCP Server 连接失败: ${failed.map((f) => `${f.id}(${f.error})`).join('; ')}`);
    }
    return manager;
  }

  let workflowErrors = [];
  async function reloadWorkflows() {
    if (workflows.enabled === false) return [];
    workflowErrors = await service.reloadPrograms();
    return workflowErrors;
  }

  // 启动时的连接：mcp.lazy === true 时不连（CLI 纯本地命令不触发网络），否则立即连
  if (mcpEnabled && mcp.lazy !== true) {
    try {
      await ensureMcp();
    } catch (error) {
      mcpError = String(error?.message ?? error);
      log(`[runtime] MCP 初始化失败: ${mcpError}`);
    }
  }
  await reloadWorkflows();

  return {
    service,
    get mcpManager() { return manager; },
    get mcpError() { return mcpError; },
    get workflowErrors() { return workflowErrors; },
    mcpEnabled,
    workspace: workspace ? {
      root: workspace,
      dataDir: dataRootOf(workspace),
      workflowsDir: workflowsDirOf(workspace),
    } : null,
    ensureMcp,
    reloadWorkflows,
    close: async () => {
      await service.closeMcp().catch(() => {});
    },
  };
}
