# MCP 接入说明（agent-toolkit）

## 1. Agent Host 如何调用本工具（MCP Server）

```jsonc
// Agent Host 的 MCP 配置示例（stdio）
{
  "mcpServers": {
    "toolkit": {
      "command": "node",
      "args": ["C:/tools/my-workshop/src/mcp.mjs"],
      "env": { "AGENT_TOOLKIT_CONFIG": "C:/tools/my-workshop/config.json" }
    }
  }
}
```

可用工具：
- 直接能力：`capability_list` → `capability_get` → `capability_invoke`
- Workflow：`workflow_list / workflow_validate / workflow_run / workflow_wait / workflow_status / workflow_inspect / workflow_result / workflow_resume / workflow_cancel / workflow_recover / workflow_compare / workflow_stats`
- 旧名（兼容）：`list / validate_program / run_program / run_inline / wait / resume / status / inspect / result / cancel / recover / compare / stats / acceptance`

`capability_invoke` 走统一 `invokeCapability`：输入校验 → approval 检查 → Provider 分派 → 输出校验 → 归一化结果 `{ ok, capabilityId, provider, result|error, meta }`。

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
      "enabled": true
    }
  ]
}
```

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

安全规则：只允许 `https://`；默认拒绝 localhost / 127.* / 10.* / 172.16-31.* / 192.168.* / 169.254.* 等本机与私网地址（含重定向目标）；
本地测试用 `createMcpClientManager({ allowPrivateNetwork: true })` 或 CLI `--allow-private` 放开。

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

Runner 不区分 Provider：每一步都经 `src/providers/invoke.mjs` 的 `dispatchProvider` 分派。
非幂等远程操作（未声明只读的 MCP 工具）失败后不自动重试；取消本地等待不代表远程副作用被撤销。

## 5. 测试方法（不需要真实外部账号）

- `test-fixtures/mcp-echo-server.mjs`（stdio）与 `test-fixtures/mcp-http-server.mjs`（Streamable HTTP）。
- `test/mcp-client.test.mjs`：连接、工具发现、调用、错误、超时、取消、重连、禁用、脱敏、SSRF。
- `test/mcp-server.test.mjs`：用官方 SDK Client 连 `src/mcp.mjs`，验证直接能力调用与 Workflow 工具。
- `test/workflow-providers.test.mjs`：native → llm（本地假端点）→ mcp（本地 fixtures）→ native 的跨 Provider 工作流。
