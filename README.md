# agent-toolkit

> A host-agnostic capability toolkit for AI agents, providing native capabilities, LLM-powered capabilities, external MCP integrations, and optional workflow execution.

一个与 Agent Host 解耦的通用能力工具集：统一管理本地能力（native）、模型能力（llm）与外部 MCP 能力（mcp），
并提供可选的工作流执行能力（Workflow Runtime）。本仓库由 `my-workshop` 重构而来，迁移对照见 [MIGRATION.md](MIGRATION.md)。

- **Capability**：一项带输入/输出 Schema 与执行语义的可调用能力；不管实现方式是本地 JavaScript、模型调用还是远程 MCP 工具，都走同一套注册表与合同。
- **Provider**：能力的实际执行来源（`native` / `llm` / `mcp`）。
- **Workflow**：多个 Capability 的组合（JSON 步骤）；**Workflow Runtime** 负责执行 Workflow，不关心每一步的 Provider。
- **MCP Client**：连接任意经明确配置与授权的外部 MCP Server，把其工具适配成 `mcp.<server>.<tool>` Capability。
- **MCP Server**：本工具同时是一个标准 MCP Server，向 my-agent、pi、Codex、Claude 等 Agent Host 暴露直接能力调用与 Workflow 工具。

设计前提：**执行体独立于任何会话**。Workflow 跑在独立 worker 进程里，Agent Host 只负责挑能力、组 Workflow、看回执。

## 安装

需要 Node.js 20 以上（本机实测 26.13）。运行时依赖是官方 MCP SDK v2 拆分包：`@modelcontextprotocol/client@2.5.0` 与 `@modelcontextprotocol/server@2.5.0`（精确锁版本，`package-lock.json` 一致）。

```bash
npm install
npm test          # node --test
```

CLI 入口：`node src/main.mjs`（`package.json` 里 `bin` 名为 `agent-toolkit`）。

## 快速开始

```bash
node src/main.mjs capability list                       # 默认只列 exposure=direct
node src/main.mjs capability list --include-workflow    # 连数据交接类语法一起列
node src/main.mjs capability inspect text.encode        # 完整合同（旧 ID 也认）
node src/main.mjs capability invoke text.encode '{"text":"你好"}'
node src/main.mjs workflow list
node src/main.mjs workflow run copy-text '{"from":"C:/work/in.txt","to":"out.txt"}'
node src/main.mjs workflow inspect <runId>
node src/main.mjs workflow result <runId> [stepId]
```

旧命令（`run` / `resume` / `inspect` / `cancel` / `recover` / `config` / `list`）仍然可用；旧 Capability ID 全部按别名解析。

新主名是 `--workspace`（`--workshop`、`AGENT_TOOLKIT_WORKSHOP_DIR`、`workshopRoot()` 仍兼容）：

```bash
node src/main.mjs --workspace C:/work/my-ws workflow run copy-file '{...}'
# 数据根 = <ws>/.agent-toolkit（旧 .my-workshop 仍然可读）；工作流目录 = <ws>/workflows（旧 programs 兼容）
```

## 统一 Capability 合同

注册表只有**一张表**（`src/core/registry.mjs`），所有能力共享同一合同（`src/core/contract.mjs`）：

| 字段 | 取值 | 说明 |
|---|---|---|
| `id` | 规范 ID，如 `filesystem.read_file` | 领域化命名；旧 ID 在 `CAPABILITY_ALIASES` 里永久可查 |
| `legacyIds` | `["read-file"]` | 旧 ID 别名列表 |
| `provider` | `{ type: 'native' \| 'llm' \| 'mcp' }` | 决定由哪个 Provider 执行（mcp 还带 `server` / `tool`） |
| `effects` | `pure` / `filesystem.read` / `filesystem.write` / `network` / `model.inference` / `external.read` / `external.write` | 参与执行策略与重试判断，不是展示标签 |
| `writeScope` | `none` / `run_staging` / `run_output` / `workspace` | 写边界分类；真正的越界拦截仍由 `policy.mjs` + `paths.mjs` 在运行期做 |
| `idempotency` | `idempotent` / `non_idempotent` / `unknown` | 决定失败后是否允许自动重试（`unknown` 不自动重试） |
| `approval` | `none` / `required` / `policy` | 直接调用与 Workflow 走同一套 `evaluatePolicy`；`approval!=none` 需要受信任运行环境注入的 Approval Provider（见「安全与审批」）；没有来源一律 fail closed |
| `exposure` | `direct` / `workflow` / `internal` | `direct` 才默认出现在模型工具清单；`workflow` 只供 Workflow 使用（如 `text.encode`、`data.json.get`）；`internal` 永不外露 |
| `timeoutMs` | 毫秒 | 单步超时（Workflow Runtime 与 Provider 都遵守） |
| `inputSchema` / `outputSchema` | JSON Schema 子集 | 调用前/后统一校验（`src/core/validate.mjs`） |
| `execute` | 函数 | 统一实现入口（旧字段 `run` 指向同一函数） |
| `boundary` / `effect` / `writes` / `reversible` | 旧字段 | 保留：`boundary` 是执行期真规则（`observe / transform / produce / verify / commit / organize`） |

### Capability 清单

| 领域 | 规范 ID | Provider | 旧 ID |
|---|---|---|---|
| filesystem | `filesystem.read_file` / `write_file` / `list_directory` / `append_file` / `move_path` / `delete_path` / `restore_path` / `promote_file` | native | `read-file` / `write-file` / `list-dir` / `append-file` / `move-path` / `delete-path` / `restore-path` / `promote-file` |
| text | `text.decode` / `encode` / `replace` / `merge` / `slice` / `diff` / `strip_fence` / `split_lines` / `fill_template` | native | `decode-text` / `encode-text` / `replace-text` / `merge-text` / `slice-text` / `diff-text` / `strip-fence` / `split-lines` / `fill-template` |
| data | `data.json.get` / `data.json.set` / `data.csv.parse` / `data.csv.build` / `data.array.transform` / `data.verify` / `data.verify_number` | native | `json-get` / `json-set` / `csv-parse` / `csv-build` / `array-transform` / `verify-data` / `verify-number` |
| document | `document.extract` | native | `extract-document` |
| generation | `generation.extract` / `draft` / `draw` / `animate` / `judge` | llm | `extract` / `draft` / `draw` / `animate` / `judge` |
| external MCP | `mcp.<server_id>.<tool_name>` | mcp | （新增，动态注册） |

数据交接类（`text.*` 除 `text.diff`、`data.json.*`、`data.csv.*`、`data.array.transform`）默认 `exposure=workflow`：
在 Workflow 里照用，但不出现在默认直接工具清单（`capability_list` 要 `includeWorkflow:true` 才列出）。

## Provider 体系

```
Workflow Step → Capability Registry → Unified Invoke (src/providers/invoke.mjs)
                                         ├── native.mjs  （本地确定性代码，直接调 execute）
                                         ├── llm.mjs     （模型驱动能力，保留各自 Prompt 与输出解析）
                                         └── mcp.mjs     （MCP Client 调用远程工具，归一化结果与错误）
```

- `src/providers/invoke.mjs` 提供两个入口：
  - `dispatchProvider(capability, input, ctx)`：Workflow Runtime 用（超时/重试/校验由 Runtime 掌控）；
  - `invokeCapability(id, input, ctx)`：受控直接调用（MCP `capability_invoke` / CLI），做 exposure/approval 检查、输入输出校验，返回归一化 `{ ok, capabilityId, provider, result | error, meta }`。
- 重试判定看 `idempotency`，不是看异常类型：`unknown`（未声明只读的 MCP 工具）与 `non_idempotent`（commit / organize / 外部写）失败后不自动重试。
- 本地 `AbortSignal` 取消只中断这次等待，不代表远程副作用被撤销；非幂等远程操作失败时结果可能「不确定」，需先用查询类工具确认。

## MCP Client：连接外部 MCP Server

在仓库根或工作区放 `mcp-servers.json`（示例见 `mcp-servers.example.json`；环境变量 `AGENT_TOOLKIT_MCP_CONFIG` 可指定路径）。

```json
{
  "servers": [
    {
      "id": "browser",
      "transport": "stdio",
      "command": "node",
      "args": ["C:/tools/agent-browser/mcp-server.mjs"],
      "env": { "BROWSER_TOKEN": { "source": "env", "name": "AGENT_BROWSER_TOKEN" } },
      "enabled": true
    },
    {
      "id": "github",
      "transport": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": { "source": "env", "name": "GITHUB_MCP_TOKEN" } },
      "enabled": true
    }
  ]
}
```

规则：

- `transport` 只支持 `stdio` 与 `http`（Streamable HTTP，官方 SDK `StreamableHTTPClientTransport`）。
- `enabled` 必须显式为 `true` 才会连接并注册工具（默认不启用）。
- **配置里不存明文密钥**：敏感键（token / key / secret / password / authorization / cookie / credential）的值必须是 `{ "source": "env", "name": "ENV_NAME" }`，否则配置校验拒绝（`MCP_CONFIG_SECRET_INLINE`）；`env` 缺失报 `MCP_ENV_MISSING`。
- Server ID 唯一（`/^[a-z0-9][a-z0-9_-]{0,40}$/`），工具注册为 `mcp.<server>.<tool>`。
- **远程 Annotation 只是提示，不授予信任**。每个工具的 `trust / approval / idempotency / exposure` 来自本地配置的 `tools` 策略表：

```json
{
  "servers": [{
    "id": "gmail", "transport": "http", "url": "https://mcp.example.com/mcp", "enabled": true,
    "tools": {
      "search_messages": { "enabled": true, "trust": "read_only", "approval": "none", "idempotency": "idempotent", "exposure": "direct" },
      "send_message": { "enabled": true, "trust": "external_write", "approval": "required", "idempotency": "non_idempotent" },
      "delete_message": { "enabled": false }
    }
  }]
}
```

- 未配置的工具默认 `trust=unknown`、`approval=required`、`idempotency=unknown`、`effects=[network, external.write]`（按潜在写处理）。
- 给了 `tools` 表时未列出的工具默认禁用（`allowUnlistedTools:true` 放开）；`enabled:false` 永不注册。
- `readOnlyHint:true` 不能把工具变成可信只读；`idempotentHint:true` 不能覆盖本地 `unknown`；`destructiveHint:true` 只能把 `approval=none` 提升为 `required`。
- 合同同时记录 `trust`、`policySource`（`local_config` / `default_policy`）与 `remoteAnnotations`，三种来源分离。
- HTTP 端点检查：只收 `https://`；默认拒绝 localhost / 127.* / 10.* / 172.16-31.* / 192.168.* / 169.254.* 等本机与私网地址（防 SSRF），重定向目标同样检查；测试/本地联调由选项 `allowPrivateNetwork:true` 放开。
- 断线后下一次调用自动重连并刷新工具；`setEnabled(id,false)` 断开并注销该 Server 的远程能力。
- 日志与 `status()` 不输出 env / headers 值，只列 `envKeys` / `headerKeys`，URL 去掉 userinfo。

CLI：

```bash
node src/main.mjs mcp list
node src/main.mjs mcp tools browser
node src/main.mjs mcp call browser navigate '{"url":"https://example.com"}'
node src/main.mjs mcp refresh
```

`service.initMcp()` 在 MCP Server 进程启动时自动调用（连接 `enabled:true` 的 Server 并注册远程能力）。

## MCP Server：向 Agent Host 暴露能力

`node src/mcp.mjs [--workspace <工作区>]`（stdio，官方 MCP SDK v2 实现；`--workshop` 兼容）。

**直接能力调用**：

| 工具 | 说明 |
|---|---|
| `capability_list` | 列出统一能力；默认只列 `exposure=direct`，`includeWorkflow:true` 列全；可按 `provider` 过滤 |
| `capability_get` | 查完整合同（`id` 可用旧别名） |
| `capability_invoke` | 直接调用一个 `exposure=direct` 的能力（统一 invoke：Exposure → Approval → 输入校验 → Provider 分派 → 输出校验）。**没有 `approved` 参数**：模型不能自我批准；需要审批的能力在没有可信 Host 审批渠道时返回 `APPROVAL_REQUIRED` |

**Workflow 工具**（新命名 + 旧名保留）：

`workflow_list`、`workflow_validate`、`workflow_run`、`workflow_run_inline`、`workflow_wait`、`workflow_status`、`workflow_inspect`、`workflow_result`、`workflow_resume`、`workflow_cancel`、`workflow_recover`、`workflow_compare`、`workflow_stats`。

旧工具名（同实现）：`list`、`validate_program`、`acceptance`、`run_program`、`run_inline`、`wait`、`resume`、`status`、`compare`、`stats`、`inspect`、`result`、`cancel`、`recover`。

- `list` 返回 `{ capabilities, functions, builtins, programs }`：`capabilities` 是统一新视图（规范 ID）；`functions`（LLM）与 `builtins`（native）是旧客户端兼容视图（旧 ID）。
- 错误统一为 `{ ok:false, error:{ code, message, retryable, hint? } }`，走 `isError:true` + `structuredContent`。
- Resources / Prompts 尚未实现（仅 Tools）；见「遗留问题」。

## Workflow Runtime

Workflow JSON（`workflows/<id>/manifest.json` + `program.json`，旧 `programs/` 兼容）：

```json
{
  "steps": [
    { "id": "read", "capability": "filesystem.read_file", "input": { "path": "$input.from" } },
    { "id": "dec", "capability": "text.decode", "input": { "base64": "$steps.read.output.base64" } },
    { "id": "draft", "capability": "generation.draft", "input": { "materials": "$steps.dec.output.text", "maxChars": 800 } },
    { "id": "echo", "capability": "mcp.browser.echo", "input": { "text": "$steps.draft.output.text" } }
  ]
}
```

- 引用：`$input.<字段>`、`$steps.<更早步骤 id>.output.<字段>`；提交/加载时静态校验引用（`PROGRAM_REF_UNRESOLVED`），运行期打不中报 `REF_UNRESOLVED`。
- `map`（按数组逐元素执行）与 `concurrency`（1–32，默认 4）；`commit` / `organize` 不许 map。
- 每步一个独立 detached worker 进程；步骤成功立刻原子落盘（临时文件 + rename）。
- 取消是 run 级合作取消（写 `logs/cancel.json` + AbortController）；`kill` 只结束该 run 自己的 worker 进程树。
- 续跑 `workflow resume <runId> --patch '{"stepId":{"field":"value"}}'`：已成功步骤原样继承（不重新调模型），从第一个失败步骤接着跑。
- `inspect`/`wait` 的 `steps[].output` 默认是摘要（数组变 `[N 项]`、长文本截断）；真值用 `workflow result <runId> [stepId]` 按步取。
- 历史数据目录形状不变：`<dataRoot>/runs/<runId>/{run.json,input/,logs/,staging/}`、`output/<runId>/`。

模块边界：`src/workflows/`（`runtime.mjs` / `validator.mjs` / `registry.mjs` / `persistence.mjs` / `index.mjs`）是对外门面；实现体仍在 `src/core/runner.mjs`（历史路径，测试与旧 run 依赖它，经 `src/workflows/runtime.mjs` 暴露）。

## 与 Agent Host（my-agent）的分工

- my-agent 是 Agent Host：负责对话主循环、模型路由、会话/委员、Prompt Composer（人格/Rules/Skills/Memory）、内置文件工具与 MCP Manager；agent-toolkit 保持独立执行引擎，负责确定性多步执行、能力合同、审批、Workflow、Detached Worker 与执行记录/交付。两者通过 stdio MCP 通信，不互相复制 Registry/Manager/Runtime。
- 工作区接口：`--workspace <目录>`（`--workshop` 兼容），数据根 `<workspace>/.agent-toolkit`（旧 `.my-workshop` 可读），工作流目录 `<workspace>/workflows`（旧 `programs/` 兼容）。

## 工作区与 Agent 身份边界（2026-12-16）

Workspace 是**任务/执行资源**，不是 Agent 身份属性：

- Agent 身份（Persona、Memory、Sessions、权限引用）由 Host 管理；agent-toolkit 不读取、不保存 Host 身份数据，也不要求委员固定绑定某目录。
- 一个任务由调用方（Host 的任务级 Execution Context）在运行时指定 0 个、1 个或多个工作区；每个工作区启动一份 `--workspace` 进程，进程之间数据根与 run 历史隔离。
- 工作区目录用于执行边界与交付：`read-file` / `extract-document` / `list-dir` 等按工作区与 `READ_ROOTS` 限制读取；`write-file` 只写 run staging；`promote-file` 只从 staging/output 交付到授权工作区；junction/符号链接与写入策略仍由 `paths.mjs` / `policy.mjs` 强制。
- Host 可把任务级环境变量传给对应工作区进程；不传某工作区参数时执行引擎不会扩权到未授权目录，`delete-path` / `move-path` 等 organize 能力在没有工作区上下文时直接拒绝 `PATH_OUTSIDE_WORKSHOP`。
- my-agent 通过 `AGENT_TOOLKIT_LLM_*`（旧的 `MY_WORKSHOP_LLM_*` 兼容）传入委员模型配置；模型密钥只进子进程环境，不写配置/日志。
- 服务自述：MCP `initialize.instructions` 说明服务身份、职责、工具分类、使用注意、副作用/安全边界与不支持能力；Host 只把它当能力说明，审批/只读/暴露仍由本地策略决定。
- 输入输出与状态语义：`validate_program` 预检不执行；`inspect/wait` 的步骤输出是摘要，真值用 `result`；`OUTCOME_UNKNOWN` 不自动重试，续跑要先核对（`acknowledgeUnknown`）。详见 `docs/mcp-integration.md`。

## 安全与可靠性

- **文件系统**：所有写入按真实路径（realpath，junction / symlink 展开后）判断边界；`produce` 只能写本次 run 的 staging，`commit` 只能写 output 或工作区，`organize` 只动工作区且不碰 `.agent-toolkit` / `.my-workshop`；覆盖默认改为版本号/备份；删除进回收站（可恢复）；同一路径写入走 `src/core/file-lock.mjs`（进程内串行 + 跨进程锁）。
- **不提供通用命令执行**：没有 `run-command` 或等价万能接口；模型不能通过参数启动新命令或新 MCP Server。
- **MCP 安全**：外部 Server 的返回内容（邮件、网页、Issue、文档）是不可信输入，只是数据不是指令；写类远程工具默认需要批准；非幂等操作不自动重试。
- **日志**：运行记录与事件不含 API Key / Token / Authorization；MCP 状态只暴露键名。
- **审批（可信 Approval Provider）**：`approval!=none` 的能力在直接调用和 Workflow 中都经过 `evaluatePolicy`：
  - 没有运行时注入的 Approval Provider → `APPROVAL_REQUIRED`（fail closed）；
  - 凭证绑定 `capabilityId + providerType + inputHash + workspaceId + approvalPolicy + 有效期`，一次性核销（改输入/过期/重放/跨能力全部拒绝，`retryable=false`）；
  - 来源只能是受信任运行环境：CLI 人工 `--approved`（`createCliApprovalProvider`）、测试/宿主注入的 `createBrokerApprovalProvider`、Workflow 运行时默认的 `createPolicyApprovalProvider`（只放行本地文件边界能力，外部写不放行）；
  - MCP `capability_invoke` 没有任何审批参数；CLI `mcp call` 也走统一策略（不再是后门）。
- **Exposure 执行期强制**：`direct` 只允许直接调用；`workflow` 拒绝直接调用、允许 Workflow；`internal` 拒绝直接调用与 Workflow（只能可信内部上下文 `ctx.internal`）。`capability_list` 过滤与执行权限同一份规则。
- **不确定外部结果**：MCP 传输层超时/断连且幂等性不是 `idempotent` → `OUTCOME_UNKNOWN`（不自动重发）；续跑该步骤需 `acknowledgeUnknown` / `--acknowledge-unknown`（先核对再续跑）。
- **MCP Client 网络边界**：`allowPrivateNetwork` 与 `allowInsecureHttp` 独立；拒绝 URL userinfo；`allowedHosts` allowlist；IPv4/IPv6/mapped/ULA/link-local/云元数据/非标准 IP + DNS 解析检查 + 重定向逐跳检查；stdio 子进程只拿系统必需变量 + 显式 env/`inheritEnv`，不继承 LLM Key；日志/状态/args/URL 脱敏。

## 配置与环境变量

新前缀 `AGENT_TOOLKIT_*` 为主，旧前缀 `MY_WORKSHOP_*` 作为兼容别名（新名非空时新名赢）。

| 变量 | 说明 |
|---|---|
| `AGENT_TOOLKIT_DATA_DIR` | 数据根（runs/output） |
| `AGENT_TOOLKIT_WORKSPACE_DIR` | 工作区根（`--workspace` 自动设置；旧名 `AGENT_TOOLKIT_WORKSHOP_DIR` 兼容） |
| `AGENT_TOOLKIT_PROGRAMS_DIR` | 工作流目录（`--workspace` 时为新 `workflows/`） |
| `AGENT_TOOLKIT_MCP_ALLOW_PRIVATE_NETWORK` / `AGENT_TOOLKIT_MCP_ALLOW_INSECURE_HTTP` | 显式放开本地测试 MCP Server（两个独立开关） |
| `AGENT_TOOLKIT_CONFIG` | 只读这一个配置文件 |
| `AGENT_TOOLKIT_LLM_URL` / `LLM_BASE_URL` / `LLM_KEY` / `LLM_MODEL` / `LLM_THINKING` | 模型接入（覆盖 config.json 的 `llm`） |
| `AGENT_TOOLKIT_READ_ROOTS` | read-file / list-dir 额外允许读的根（分号分隔） |
| `AGENT_TOOLKIT_STEP_TIMEOUT_MS` / `RUN_TIMEOUT_MS` | 超时 |
| `AGENT_TOOLKIT_MCP_CONFIG` | MCP Client 配置文件路径（默认 `mcp-servers.json`） |
| `AGENT_TOOLKIT_SCAN_ROOTS` / `SCAN_DEPTH` | 面板扫描根与深度 |
| `AGENT_TOOLKIT_NO_MCP` | `1` 时 MCP Server 启动不连接外部 MCP Server |

`config.json` 形状不变：`{ "llm": { "baseUrl" | "url", "model", "key" | "keyEnv" | "keyFile", "roles": {...}, "thinking": ... } }`。
密钥不写进仓库；`resolveKey` 支持 `key` / `keyEnv` / `keyFile`。

## 数据目录与兼容

- 新工作区默认数据根 `.agent-toolkit/`，工作流目录 `workflows/`；旧的 `.my-workshop/` 与 `programs/` 继续可读；旧工作区不会被自动改名。
- `node scripts/migrate-workshop.mjs <工作区> [--apply] [--programs] [--verify-hash]`：默认只规划（dry-run），`--apply` 才复制；目标已存在拒绝覆盖；复制后校验文件数与大小；旧目录保留。
- 旧 Workflow JSON（旧 Capability ID）照常执行；旧运行记录（`.my-workshop/runs/...`）照常能 `inspect` / `result` / `resume`。
- 旧 MCP 工具名、旧 CLI 命令、旧环境变量全部保留兼容。

## 目录结构

```
src/
  capabilities/          # 各 Capability 实现（native 与 llm 的 Prompt/解析）
  providers/             # native.mjs / llm.mjs / mcp.mjs / registry.mjs / invoke.mjs
  core/
    contract.mjs         # 统一 Capability 合同归一化
    registry.mjs         # 单一 Capability Registry + 旧 ID 别名
    policy.mjs           # boundary 执行期规则、evaluatePolicy（Exposure/Approval/写边界/重试判定）
    approval.mjs         # 可信 Approval Provider（broker / CLI / deny / local-policy）
    runtime.mjs          # createToolkitRuntime：CLI/MCP Server/Panel/Worker 共用初始化
    workspace.mjs / workspace-identity.mjs
    env.mjs              # AGENT_TOOLKIT_* → MY_WORKSHOP_* 兼容
    workspace.mjs        # .agent-toolkit / .my-workshop、workflows / programs 兼容
    runner.mjs           # Workflow Runtime 实现
    service.mjs          # 对外唯一入口（能力注册、Workflow、MCP 管理）
    validate.mjs / paths.mjs / file-lock.mjs / llm-client.mjs / ...
  mcp/
    client/              # 官方 SDK MCP Client（config.mjs / manager.mjs / index.mjs）
    server/              # 官方 SDK MCP Server（tools.mjs / create.mjs）
  workflows/             # Workflow 子系统门面（runtime / validator / registry / persistence）
  main.mjs               # CLI
  mcp.mjs                # MCP Server 入口
  panel.mjs              # Web 面板（工作区 / Workflow / 运行记录）
workflows/               # 工作流定义（原 programs/）
scripts/                 # 迁移脚本、UI 检查脚本
test/                    # node --test 测试（含 MCP 集成、跨 Provider、兼容）
docs/                    # 架构与 MCP 使用说明
```

## 测试

```bash
npm test                          # node --test（全量）
node --test test/mcp-client.test.mjs test/mcp-server.test.mjs test/workflow-providers.test.mjs
npm run ui:check                  # 面板冒烟（需本机 Edge）
```

MCP 测试全部使用本地模拟 Server（`test/fixtures/`）与本地假模型端点，不打真实外部服务、不需要 OAuth 配置。

## 遗留问题

- MCP Resources / Prompts 尚未实现（只支持 Tools）。
- 未真实接入 Browser / GitHub / Gmail 等外部 MCP Server（只完成通用 MCP Client 与本地模拟验证）。
- 面板只更新了术语与目录布局适配，未把 MCP 管理界面/审批界面放进面板。
- `src/core/runner.mjs` 仍是 Workflow Runtime 的实现体，`src/workflows/` 是门面层（本轮未物理搬移）。
- 远程 MCP 的审批目前只能由宿主/测试注入 Approval Provider；MCP Server 模式没有交互式审批通道（高风险能力 fail closed）。
- 第二轮审计与修复记录见 `docs/ARCHITECTURE-AUDIT-2026-12-15.md`。
