# 架构审计与第二轮修复记录（2026-12-15）

范围：`src/core/{contract,registry,policy,service,runner,worker}.mjs`、`src/providers/`、`src/mcp/{client,server}/`、
`src/workflows/`、`src/main.mjs`、`src/mcp.mjs`、`src/panel.mjs`、`test/`、`test-fixtures/`、文档与依赖。

## 1. 审计发现的问题（根因）

| # | 问题 | 根因 |
|---|---|---|
| P0-1 | 远程 MCP 工具 `readOnlyHint:true` 被当成可信只读：`approval=none`、`idempotency=idempotent`、`effects=external.read` | `buildMcpCapability()` 直接从远程 `annotations` 推导本地安全字段，没有本地工具策略 |
| P0-2 | 模型可自我批准：MCP `capability_invoke` 接受 `approved:true` 参数；`checkApproval` 读 `ctx.approved` | 审批语义绑在模型可填的参数上；没有可信审批来源抽象，也没有绑定操作内容的凭证 |
| P0-3 | Workflow 绕过审批：runner 的 `attemptStep` 只做 `checkContext`，没有 approval 检查 | 直接调用与 Workflow 调用是两套策略路径，不是同一个策略模块 |
| P0-4 | Exposure 只在 `capability_list` 过滤与 `ctx.requireDirect` 时检查；Workflow 可调 internal；`internal` 规则缺失 | 列表过滤和执行权限不是同一份规则；没有 invokeMode 概念 |
| P1-1 | 含 MCP 能力的 Workflow 不能交给 detached Worker（`isStandardCapability` 快照不含动态注册的 MCP 能力）；Capability Contract 里存了 `provider.manager` 运行时对象 | 动态能力与标准能力快照脱节；Manager 被塞进合同而不是运行时上下文 |
| P1-2 | 文件型 Workflow 引用 `mcp.*` 在加载时失败（service 导入时先加载 Workflow，MCP 尚未初始化）；CLI `workflow run` 不初始化 MCP | 初始化顺序反了，且依赖模块导入副作用；各入口各自为政 |
| P1-3 | SDK 仍为 v1 单体包 `@modelcontextprotocol/sdk@1.32.2` | 未迁移到官方 v2 拆分包 |
| P1-4 | 外部写操作超时/断连后可能自动重试；`OUTCOME_UNKNOWN` 没有语义；续跑不区分不确定结果 | `callTool` 失败被当成普通错误；`invokeMcp` 无传输层分类 |
| P1-5 | SSRF 只查 hostname 字符串（未查 DNS 解析、IPv4-mapped IPv6、重定向）；`allowPrivateNetwork` 同时放开了明文 http；stdio 子进程继承全部环境变量（含 LLM Key）；args 未脱敏 | 安全边界只做了表层字符串检查；`StdioClientTransport` 未显式构造隔离环境 |
| P1-6 | `checkUnifiedDeclaration()` 从未被调用；writeScope/effects 与 boundary 的不一致只在文档里 | 合同归一化缺约束校验 |
| P2-1 | `service.mjs` 顶层 `await loadPrograms()` 抛错会拖垮整个模块导入；注释仍写「内置动作不进能力表」 | 历史遗留 |
| P2-2 | 新 API 仍以 `--workshop` / `WORKSHOP_DIR` / `workshopRoot()` / `workshop-identity.mjs` 为主 | 第一轮只做了兼容别名，没给新主名 |
| P2-3 | `config.phone.json` 是设备专用配置却入库；文档仍是 v1 SDK 与旧审批描述 | 仓库清理与文档滞后 |

## 2. 修改方案（已实施）

### P0：信任与审批
- 新增 `src/core/approval.mjs`：
  - `createApprovalBroker`：签发/核销一次性审批凭证，绑定 `capabilityId + providerType + inputHash + workspaceId + approvalPolicy + 有效期`；随机 24 字节 token；防重放（`APPROVAL_REPLAYED`）、过期（`APPROVAL_EXPIRED`）、改输入（`APPROVAL_INPUT_MISMATCH`）、跨能力/工作区（`APPROVAL_INVALID`）。
  - `createDenyApprovalProvider` / `createCliApprovalProvider`（仅 CLI 人工 `--approved`）/ `createBrokerApprovalProvider`（预签发绑定输入的凭证）/ `createPolicyApprovalProvider`（Workflow 运行时默认：本地文件边界能力放行，外部写不放行）。
- `src/core/policy.mjs`：`checkApproval` 改为异步，只认运行时注入的 `ctx.approvalProvider`；无 Provider → `APPROVAL_REQUIRED`（fail closed）；拒绝 → `APPROVAL_DENIED`；两者 `retryable=false`。删除 `ctx.approved` 语义。
- `src/core/policy.mjs`：新增 `evaluatePolicy()`，顺序 Exposure → 合同自洽 → Approval → 写边界上下文；`invokeCapability`（直接调用）与 runner `attemptStep`（Workflow）共用同一入口。
- `src/mcp/server/tools.mjs`：删除 `capability_invoke` 的 `approved` 参数与语义；MCP 直接调用不注入审批 Provider，需要审批的能力一律 `APPROVAL_REQUIRED`。
- CLI `capability invoke --approved` 保留为人工确认入口：只有命令行显式传参才注入 `createCliApprovalProvider({approved:true})`；CLI `mcp call` 也改走统一策略（不再绕过审批）。

### P0：MCP 工具信任模型
- `src/providers/mcp.mjs` 新增 `resolveToolPolicy(serverConfig, toolName, annotations)`：
  - 本地 `mcp-servers.json` 的 `servers[].tools.<name>` 是唯一信任来源：`enabled / trust / approval / idempotency / exposure`；
  - 未配置工具默认 `trust=unknown`、`approval=required`、`idempotency=unknown`、`effects=[network, external.write]`；
  - 远程 `readOnlyHint` 不再提升任何本地字段；`destructiveHint:true` 只能把 `approval=none` 提升为 `required`；`idempotentHint:false` 可把默认值降为 `unknown`；
  - `tools` 白名单存在时，未列出的工具默认禁用（`allowUnlistedTools:true` 可放开）；`enabled:false` 永不注册；
  - 合同记录 `trust / policySource / remoteAnnotations`（三来源分离：Remote Metadata / Local Tool Policy / Normalized Contract）。
- 禁用/断开 Server 时注销全部远程 Capability（旧 ID 不可再调用）。

### P0：Exposure 执行期强制
- `checkExposure`：`direct` 模式只放行 `direct`；`workflow` 模式放行 `direct|workflow`、拒绝 `internal`；`internal` 只能由可信上下文 `ctx.internal===true` 放行（不能由 Workflow JSON / MCP 参数 / CLI 输入设置）。`capability_list` 过滤与执行期用同一份规则。

### P1：MCP 生命周期与独立 Worker
- Capability Contract 的 `provider` 只保留 `{type, server, tool, transport}`，不再存 manager/client/transport；`invokeMcp` 从运行时 `ctx.mcpManager ?? 进程默认 Manager` 取连接。
- 新增 `src/core/runtime.mjs` `createToolkitRuntime({workspace, mcp, workflows, log})`：统一初始化顺序（workspace → 能力注册 → MCP Manager → 连接 enabled Server → 注册远程能力 → 重载 Workflow）；CLI 用 `mcp.lazy:true`（用到 `mcp.*` 才连），MCP Server / Worker 启动即连，Panel 启动连 MCP 并共享 `initMcp`。
- `src/core/worker.mjs`：Worker 自己 `createToolkitRuntime`（读工作区 `mcp-servers.json`、从环境变量取凭据、连 Server、注册远程能力、重载 Workflow），结束 `runtime.close()` 关闭 MCP 子进程。
- `runner.mjs`：`isDetachableCapability(id)`：标准 native/llm 与 `provider.type==='mcp'` 可独立执行；其它临时能力只能本进程执行并在 `run.json` 记 `exec:'inprocess'`（不伪装成 worker）。MCP Workflow 现在 `exec:'worker'`。
- `service.mjs` 顶层加载 Workflow 改为容错收集错误（不再因引用未连接 `mcp.*` 而导入失败）；`reloadPrograms()` 在 MCP 初始化后重载，`workflow list` 展示 `errors`。
- CLI 退出（含异常）`finally` 关闭本进程创建的 MCP Client；`workflow run` 在 Workflow 因缺能力不可用时返回 `WORKFLOW_UNAVAILABLE` 并带原因。

### P1：SDK v2 迁移
- 依赖从 `@modelcontextprotocol/sdk@1.32.2` 迁移到官方 v2 拆分包（精确锁版本）：`@modelcontextprotocol/client@2.5.0`、`@modelcontextprotocol/server@2.5.0`；删除旧单体包与未使用的 core 包。
- Client：`Client`、`StreamableHTTPClientTransport` 来自 `@modelcontextprotocol/client`，`StdioClientTransport` 来自 `@modelcontextprotocol/client/stdio`；`callTool(params, options)`（不再传 resultSchema）。
- Server：`Server` 来自 `@modelcontextprotocol/server`，`setRequestHandler('tools/list' | 'tools/call', handler)`（v2 低层 API，保留手写 JSON Schema 与旧工具契约）；`StdioServerTransport` 来自 `@modelcontextprotocol/server/stdio`。
- 测试 fixture：stdio 与 Streamable HTTP（`WebStandardStreamableHTTPServerTransport` + Node 适配）都用 v2 SDK；测试用 v2 `Client`/`StdioClientTransport` 互操作。

### P1：幂等性 / 不确定结果
- `invokeMcp`：传输层不确定失败（超时/断连/连接关闭）时，`idempotency==='idempotent'` 才重连重试一次；`non_idempotent`/`unknown` 报 `OUTCOME_UNKNOWN`（`retryable=false`），绝不盲目重发。
- `manager.callTool`：传输类错误清理连接并标记 `transport=true`，不自动重发。
- `resumeRun`：上次失败步骤为 `OUTCOME_UNKNOWN` 时默认拒绝（`RESUME_NEEDS_RECONCILIATION`），必须核对后传 `acknowledgeUnknown:true`（CLI `--acknowledge-unknown`）。

### P1：MCP Client 安全边界
- `config.mjs`：`assertSafeHttpUrl` 拆分 `allowPrivateNetwork` 与 `allowInsecureHttp`；拒绝 URL userinfo；`allowedHosts` allowlist；`isPrivateAddress/isPrivateHost` 覆盖 IPv4 私网/保留/CGNAT/回环/链路本地/云元数据、IPv6 loopback/ULA/link-local/multicast、IPv4-mapped IPv6；`assertSafeResolvedHost` 做 DNS 解析检查；重定向逐跳检查（最多 5 跳）且公网明文 http 剥离凭据头。
- `buildChildEnvironment`：stdio 子进程只拿系统必需变量（PATH/SystemRoot/TEMP 等）+ `inheritEnv` 白名单 + 显式 `env`；不继承 LLM Key 等无关密钥。
- `sanitizeServer`/`redactSecrets`：args 敏感参数、URL query token、Bearer 串脱敏；status/错误输出不泄漏密钥。

### P1：合同约束
- `normalizeContract` 注册期调用 `checkUnifiedDeclaration`：`produce→run_staging`、`commit→run_output`、`organize→workspace`、`writes↔writeScope↔effects(filesystem.write)` 自洽、MCP 不得声明本地文件写。

### P2：命名、模块边界、清理
- 新主名：`--workspace`、`AGENT_TOOLKIT_WORKSPACE_DIR`、`workspaceRoot()`、`src/core/workspace-identity.mjs`（旧名全部保留兼容）。
- `service.mjs` 修正注释；`workflows/` 仍是 Workflow 公共门面（实现体在 `core/runner.mjs`，本轮未物理搬移，避免破坏历史导入）。
- `config.phone.json` 从 Git 跟踪移除并加入 `.gitignore`（本地文件保留），新增不含具体地址的 `config.phone.example.json`。
- README / AGENTS / MIGRATION / docs/mcp-integration 更新到 v2、安全模型与新命名。

## 3. 验证结果（2026-12-15 实测）

- `npm test`：**310 tests / 308 pass / 0 fail / 2 skipped**（跳过的 2 条是 Windows 上无法造 EACCES 的 POSIX 用例），约 38s
- 新增测试：`test/security-policy.test.mjs`（11 项：对抗性 Annotation、Approval 绑定/防重放、Workflow 审批、Exposure、SSRF/DNS/重定向、环境隔离、脱敏、OUTCOME_UNKNOWN）、`test/runtime-lifecycle.test.mjs`（4 项：文件型 MCP Workflow 加载、detached Worker 父进程退出后续跑、NO_MCP 纯本地、MCP Server 共用 Runtime）
- `npm run ui:check`：**exit 0，50 通过 / 0 失败**
- `node scripts/xproc-mcp-check.mjs`：**exit 0**（9 项全通过）。修复：脚本补 `notifications/initialized`、数据目录改 `.agent-toolkit`；v2 stdio 缓冲区调大
- `node scripts/e2e-check.mjs`：**exit 0**（全部通过）。修复：`wait` 回执补 `withIdentity`（作业卡需要 workshop 身份）；脚本数据目录改 `.agent-toolkit`
- `node scripts/parallel-check.mjs`：**未全通过**（6 通过 / 3 失败）。失败项：3 条 26MB 内联输入（4000 行 × 700 元素）经 v2 SDK 请求 schema 深校验后单次启动约 3.2s，三条累计启动 9.6s > 脚本阈值 4s，且运行在第三次启动完成前就结束，导致「单条可独立观察 running」失败；并行正确性断言（并行 3.9s < 串行之和 11.1s、三条都 succeeded）通过。属 v2 SDK 大 payload 性能差异，非策略/执行正确性问题。
- 兼容性：旧 ID（`split-lines` 等）、旧 Workflow JSON（`workflows/` 与历史 `.my-workshop/` 数据）、旧命令与旧环境变量在所有测试中继续通过。
