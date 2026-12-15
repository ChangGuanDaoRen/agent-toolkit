# AGENTS.md — agent-toolkit

通用 Agent 能力工具集（原 my-workshop）：统一 Capability Registry（native / llm / mcp）、Provider 分派、
官方 SDK 的 MCP Client 与 MCP Server、可选 Workflow Runtime。改之前先读 README 与 `src/core/` 的分工，不要为了整洁重写 runner。

## 环境与依赖

- Windows 为主，Node 26，纯 JavaScript ES Modules（`.mjs`）。
- 唯一运行时依赖：`@modelcontextprotocol/sdk`（MCP Client / MCP Server 都用官方 SDK 的稳定版）。不要手写第二套 MCP 协议实现。
- 持久化只用本地 JSON / JSONL；历史 run 目录形状必须兼容（`runs/<runId>/…`）。
- 不引入数据库、向量库、工作流框架、Python 服务。

## 结构与身份

- `src/core/registry`（单一 Capability Registry + 旧 ID 别名）、`contract`（统一合同归一化）、
  `policy`（boundary / approval / exposure / 重试判定）、`validate`（schema 子集）、
  `runner`（Workflow Runtime 实现）、`service`（对外唯一入口）。
- `src/providers/{native,llm,mcp,registry,invoke}.mjs`：唯一的能力调用分派层；runner 只调 `dispatchProvider`，
  受控直接调用走 `invokeCapability`。
- `src/capabilities/`：各能力实现（5 个 LLM 能力 + native 能力）；`src/workflows/`：Workflow 子系统门面。
- `src/mcp/client/`（官方 SDK Client：stdio / Streamable HTTP，`mcp-servers.json`）与 `src/mcp/server/`（官方 SDK Server）。
- `workflows/`：Workflow 定义（原 `programs/`，旧目录兼容）。`src/panel.mjs` / `src/main.mjs` 与 MCP Server 共享同一 `service`，不复制执行逻辑。
- `data/`、`.agent-toolkit/`、`.my-workshop/`、`temp/`、`config.json`、`mcp-servers.json` 不入库；测试用 `AGENT_TOOLKIT_*`（旧 `MY_WORKSHOP_*` 兼容）指向临时目录。

## 不可破坏的运行时不变量

1. boundary 是执行期真规则：`produce` 只能写 staging，`commit` 只能写 output 或工作区，
   `organize` 只能动工作区、且不许碰 `.agent-toolkit` / `.my-workshop`；改能力必须同步 `policy`。
2. 步骤 id 会进日志文件名：只允许字母/数字/下划线/中划线/点/汉字，1–64 字，不含 `..` 或路径分隔符。
3. run 身份是 `(数据根, runId)`：一个进程可以服务多个工作区。
4. 步骤成功立刻落盘（临时文件 + rename）；`summary.json` 同样原子写。`recoverRuns` 不碰本进程还在跑的 run。
5. 取消是 run 级合作取消：写 `logs/cancel.json` 加 `AbortController`；不按 pid 杀宿主进程；cancelling 与 cancelled 是两回事。
6. `map` 不许跑 `commit` / `organize` 能力；取消不记成 `MAP_FAILED`；用量要累计。
7. 文件写边界按真实路径判断（junction / symlink 展开后再比）。这是路径校验，不是操作系统沙箱。
8. 重试看 `idempotency`：`idempotent` 才可自动重试；`non_idempotent` / `unknown` 不自动重试（外部写先确认结果）。
9. 每条 run 默认交给独立 detached worker 进程（`src/core/worker.mjs`）；父进程只写 spec、spawn、拿 runId。
10. `inspect` / `wait` 的 `steps[].output` 是摘要；真值用 `result` 按步取。
11. 同一路径写必须走 `src/core/file-lock.mjs`；commit 优先改名/版本号，不默认覆盖。
12. 新增能力必须在 `summaryOf` 能取到一句话说明（能力自带 `summary` 或登记进表），否则 `list` 里是空话，`test/list-discoverability.test.mjs` 会挂。
13. 新增能力必须有 `provider`（native/llm/mcp）；旧 ID 只在 `registry.CAPABILITY_ALIASES` 登记，不新增旧风格 ID。
14. MCP 工具注解只是提示不是权限：远程写工具 `idempotency=unknown`、`approval=policy|required`；配置里不许放明文密钥；HTTP 端点做 SSRF 检查。
15. 对外暴露的 MCP 工具：`capability_list/get/invoke` + `workflow_*` + 旧名兼容；不要把每个能力都挂成一个独立 MCP 工具。

## 测试与报告

- 改完跑 `npm test`（等价 `node --test`），失败如实报，不许写「应该通过」。
- 新增行为配回归测试；模型协议用本地假端点（`test/workflow-providers.test.mjs`），MCP 用 `test/fixtures/` 本地模拟 Server，不打真实 API、不依赖在线 MCP 与 OAuth。
- 协议字段（DeepSeek `reasoning_content`、`thinking.type` 等）要断言最终请求体，而不是只看中间变量。
- 未验证的改动不要当已验证；不确定就写清缺什么条件。

## 改法

- 只做被要求的事，不动无关文件；不进行无关重构。
- 不修改用户现有 `data/`、`.my-workshop/`、`.agent-toolkit/`、`config.json`、`mcp-servers.json`、密钥；不在源码/日志/测试里写真实 key。
- 不自动删除旧数据目录，不自动迁移（迁移走 `scripts/migrate-workshop.mjs`，默认 dry-run）。
- 模型/上下文/附件这类花钱的行为，改完要说清默认值与覆盖方式。

## 界面改动必须实测（2026-12-13）

- 改 `public/`（HTML、JS、CSS）或任何影响界面的接口后，先跑 `npm run ui:check`：它起临时实例与无头 Edge（CDP），断言关键元素真的渲染出来。
- 需要点交互的，用调试浏览器（`browser` 技能，CDP 9225）实际点一次；只跑单测不算验过界面。
- 跑不了或没跑，报告里必须写「界面未验证」，不许用「代码通过」代替「功能可用」。
- `ui:check` 依赖本机 Edge；没有 Edge 就明说缺什么条件，不许跳过不提。
