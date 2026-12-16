# MCP 接入说明（agent-toolkit）

## 1. Agent Host 如何调用本工具（MCP Server）

```jsonc
// Agent Host 的 MCP 配置示例（stdio）
{
  "mcpServers": {
    "toolkit": {
      "command": "node",
      "args": ["C:/tools/agent-toolkit/src/mcp.mjs", "--workspace", "<工作区目录>"],
      "env": { "AGENT_TOOLKIT_CONFIG": "C:/tools/agent-toolkit/config.json" }
    }
  }
}
```

服务级 `initialize.instructions` 说明服务身份、核心职责、能力分类、使用注意、副作用/安全边界与不支持的能力（独立执行引擎，不绑定某个 Host）；工具列表与 Schema 仍由 `tools/list` 提供，远程 annotations 只是提示，不授予信任。

可用工具（官方 SDK v2：`@modelcontextprotocol/server@2.5.0`）：
- 直接能力：`capability_list` → `capability_get` → `capability_invoke`（只允许 `exposure=direct`；没有 `approved` 参数，需要审批的能力在无审批渠道时返回 `APPROVAL_REQUIRED`）
- Workflow：`workflow_list / workflow_validate / workflow_run / workflow_wait / workflow_status / workflow_inspect / workflow_result / workflow_resume / workflow_cancel / workflow_recover / workflow_compare / workflow_stats`
- 旧名（兼容）：`list / validate_program / run_program / run_inline / wait / resume / status / inspect / result / cancel / recover / compare / stats / acceptance`

`capability_invoke` 走统一 `invokeCapability`：输入校验 → approval 检查 → Provider 分派 → 输出校验 → 归一化结果 `{ ok, capabilityId, provider, result|error, meta }`。

## 1.1 与 my-agent 的分工和接口

- **职责边界**：my-agent 负责 Agent 主循环、模型路由、会话/委员、Prompt Composer、内置文件工具、MCP Manager 与高层任务组织；agent-toolkit 负责确定性多步执行：统一 Capability Registry、Native/LLM/MCP Provider、Approval、Workflow Runtime、Detached Worker、执行记录/恢复/验证/交付。两者不互相复制实现。
- **通信接口**：my-agent 通过 stdio MCP 以「一个工作区一个进程」接入（`--workspace <目录>`；`--workshop` 仅为旧命令兼容别名）。工作区数据根为 `<workspace>/.agent-toolkit`，历史 `.my-workshop` 仍可读；工作流目录为 `<workspace>/workflows`，旧 `programs/` 兼容。
- **环境传给引擎**：my-agent 启动工作区型服务时设置 `AGENT_TOOLKIT_LLM_BASE_URL / AGENT_TOOLKIT_LLM_KEY / AGENT_TOOLKIT_LLM_MODEL / AGENT_TOOLKIT_LLM_THINKING`（同时保留 `MY_WORKSHOP_LLM_*` 兼容别名），并删除数据根覆盖变量，让引擎落到对应工作区；密钥只进子进程环境，不出现在 MCP 配置输出/日志。
- **状态与不确定结果**：Workflow 输入/输出通过 `runId` 与步骤 `result` 取真值（`inspect/wait` 只是摘要）；运行状态含 queued/running/succeeded/failed/cancelled/OUTCOME_UNKNOWN 等语义，非幂等/unknown 外部写超时或断连报 `OUTCOME_UNKNOWN` 不自动重试，续跑需 `acknowledgeUnknown`（先核对）。取消是 run 级合作取消，`cancelling` 不等于 `cancelled`。
- **独立使用**：agent-toolkit 仍可脱离 my-agent 单独作为 CLI / MCP Server / 面板运行；`npm test` 与 `npm run ui:check` 不依赖 my-agent。

## 2. 新增一个 stdio MCP Server（MCP Client 侧）

在仓库根或工作区放 `mcp-servers.json`（或设 `AGENT_TOOLKIT_MCP_CONFIG`）：

```json
{
  "servers": [
    {
      "id": "myserver",
      "transport": "stdio",
      "command": "node",
      "args": ["C:/path/to/my-mcp-server.mjs"],
      "env": { "MY_TOKEN": { "source": "env", "name": "MY_MCP_TOKEN" } },
      "enabled": true,
      "tools": {
        "read_thing": { "trust": "read_only", "approval": "none", "idempotency": "idempotent" },
        "write_thing": { "trust": "external_write", "approval": "required", "idempotency": "non_idempotent" }
      }
    }
  ]
}
```

本地 `tools` 策略是唯一信任来源：远程 `readOnlyHint` 不能把工具变成可信只读；未列出的工具默认 `trust=unknown / approval=required / idempotency=unknown` 且（有 `tools` 表时）默认禁用。

- `enabled` 不写或 `false` → 不连接、不注册。
- 启动后工具 `xxx` 自动注册为 `mcp.myserver.xxx` Capability（Provider type `mcp`），可在 Workflow 里直接写，也可在 `capability_list { includeWorkflow:false }` 里看到（`exposure=direct`）。
- 密钥只写 `{ "source": "env", "name": "..." }`；明文敏感值会被配置校验拒绝。

## 3. 新增一个 Streamable HTTP MCP Server（MCP Client 侧）

```json
{
  "servers": [
    {
      "id": "remote-gh",
      "transport": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": { "source": "env", "name": "GITHUB_MCP_TOKEN" } },
      "enabled": true
    }
  ]
}
```

安全规则：默认只允许 `https://` 与公网地址（拒绝 localhost/私网/IPv6 ULA/link-local/IPv4-mapped/云元数据，含 DNS 解析与重定向逐跳检查；拒绝 URL userinfo；可用 `allowedHosts` 收紧）；本地测试需要同时显式打开 `allowPrivateNetwork` 与 `allowInsecureHttp`（CLI `--allow-private --allow-insecure-http`，或环境变量 `AGENT_TOOLKIT_MCP_ALLOW_PRIVATE_NETWORK=1` / `AGENT_TOOLKIT_MCP_ALLOW_INSECURE_HTTP=1`）。stdio 子进程只继承系统必需环境变量 + 显式 `env`/`inheritEnv`，不会拿到 LLM API Key。

## 4. 在 Workflow 里组合 Native / LLM / MCP

```json
{
  "steps": [
    { "id": "read", "capability": "filesystem.read_file", "input": { "path": "$input.from" } },
    { "id": "dec", "capability": "text.decode", "input": { "base64": "$steps.read.output.base64" } },
    { "id": "draft", "capability": "generation.draft", "input": { "materials": "$steps.dec.output.text", "maxChars": 800 } },
    { "id": "call", "capability": "mcp.myserver.process", "input": { "text": "$steps.draft.output.text" } },
    { "id": "check", "capability": "data.verify", "input": { "text": "$steps.call.output.structuredContent.text", "expect": { "minChars": 1 } } }
  ]
}
```

Runner 不区分 Provider：每一步都经 `src/providers/invoke.mjs` 的 `dispatchProvider` 分派，并先过 `evaluatePolicy`（Exposure/Approval/写边界）。
含 `mcp.*` 的 Workflow 交给独立 Worker（`exec:'worker'`），Worker 自己重连 MCP Server。
非幂等/unknown 远程操作失败或响应丢失时报 `OUTCOME_UNKNOWN`，不自动重发；续跑需 `acknowledgeUnknown`。

## 5. 测试方法（不需要真实外部账号）

- `test-fixtures/mcp-echo-server.mjs`（stdio）与 `test-fixtures/mcp-http-server.mjs`（Streamable HTTP）。
- `test/mcp-client.test.mjs`：连接、工具发现、调用、错误、超时、取消、重连、禁用、脱敏、SSRF。
- `test/mcp-server.test.mjs`：用官方 SDK Client 连 `src/mcp.mjs`，验证直接能力调用与 Workflow 工具。
- `test/workflow-providers.test.mjs`：native → llm（本地假端点）→ mcp（本地 fixtures）→ native 的跨 Provider 工作流。
