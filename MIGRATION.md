# MIGRATION.md — my-workshop → agent-toolkit

本文记录 2026-12-15 的系统性重构：旧模块、旧 ID、旧配置、旧数据路径与新结构的对应关系，以及兼容策略。
审计基线：`src/` 10485 行、`test/` 44 个测试文件、`node --test` 基线全过（见本轮最终报告读数）。

## 1. 身份与术语

| 旧 | 新 |
|---|---|
| 项目名 `my-workshop` | `agent-toolkit` |
| 车间 | Workspace / Toolkit Workspace |
| 工序 / 程序（program） | Workflow |
| 函数（会调模型） + 内置动作 | Capability（统一单表） |
| 工人 | 删除（不再有该概念） |
| 工序执行器 / runner | Workflow Runtime |
| 工人名册 | Capability Registry |
| `programs/` | `workflows/`（兼容读 `programs/`） |
| 车间数据目录 `.my-workshop/` | Toolkit Data Directory `.agent-toolkit/`（兼容读 `.my-workshop/`） |
| 环境变量前缀 `MY_WORKSHOP_*` | `AGENT_TOOLKIT_*`（旧名作兼容别名） |
| CLI `node src/main.mjs run ...` | `agent-toolkit workflow run ...`（旧命令保留） |

本项目自带文本、代码注释、测试标题里残留的「车间 / 工序 / 工人 / 委员 / 施工 / 工装」一律改为工程术语；
Node.js / MCP / 操作系统本身的技术词（process、worker 进程变量 `AGENT_TOOLKIT_WORKER` 等）不在此列。

## 2. 模块迁移

| 旧位置 | 新位置 | 说明 |
|---|---|---|
| `src/core/registry.mjs` 两张表（capabilities + builtins） | 同一文件，一张 `capabilities` 表 + 别名索引 | `registerBuiltin` 作为兼容别名保留，不再是身份分类 |
| `src/core/policy.mjs` boundary 规则 | 同文件 + `src/core/contract.mjs` | boundary 仍是执行期真规则；新增 `provider / effects / writeScope / idempotency / approval / exposure / timeoutMs / execute` |
| 能力内部的 `run()` / `contract.run` | `execute()`（`run` 保留为兼容字段） | 统一合同字段名 `execute` |
| runner 直接 `capability.run(...)` | `src/providers/invoke.mjs` → `native.mjs` / `llm.mjs` / `mcp.mjs` | Workflow Runtime 不再知道具体实现方式 |
| `src/core/runner.mjs` | 保留物理位置（历史 run 与测试直接依赖路径） | 新增 `src/workflows/` 门面（runtime / registry / validator / persistence）导出 workflow 级接口 |
| `src/mcp.mjs` 手写 JSON-RPC 服务端 | `src/mcp.mjs`（入口，兼容 `--workshop`） + `src/mcp/server/`（官方 SDK） | 工具名新旧并存 |
| 无 MCP Client | `src/mcp/client/`（官方 SDK：stdio + Streamable HTTP） | 远程工具注册为 `mcp.<server>.<tool>` Capability |
| 无 Provider 目录 | `src/providers/{native,llm,mcp,invoke}.mjs` | 统一 invoke 入口 |
| `src/main.mjs` 旧命令 | 旧命令保留 + `capability` / `workflow` / `mcp` 子命令 | |
| `src/panel.mjs` 文案 | 术语更新（Workspace / Workflow / Capability） | 布局与功能不变 |

## 3. Capability ID 迁移（新 ID 为主，旧 ID 永久可查）

| 旧 ID | 新 ID |
|---|---|
| `read-file` | `filesystem.read_file` |
| `write-file` | `filesystem.write_file` |
| `list-dir` | `filesystem.list_directory` |
| `append-file` | `filesystem.append_file` |
| `move-path` | `filesystem.move_path` |
| `delete-path` | `filesystem.delete_path` |
| `restore-path` | `filesystem.restore_path` |
| `promote-file` | `filesystem.promote_file` |
| `decode-text` | `text.decode` |
| `encode-text` | `text.encode` |
| `replace-text` | `text.replace` |
| `merge-text` | `text.merge` |
| `slice-text` | `text.slice` |
| `diff-text` | `text.diff` |
| `strip-fence` | `text.strip_fence` |
| `split-lines` | `text.split_lines` |
| `fill-template` | `text.fill_template` |
| `json-get` | `data.json.get` |
| `json-set` | `data.json.set` |
| `csv-parse` | `data.csv.parse` |
| `csv-build` | `data.csv.build` |
| `array-transform` | `data.array.transform` |
| `verify-data` | `data.verify` |
| `verify-number` | `data.verify_number` |
| `extract-document` | `document.extract` |
| `extract` | `generation.extract` |
| `draft` | `generation.draft` |
| `draw` | `generation.draw` |
| `animate` | `generation.animate` |
| `judge` | `generation.judge` |
| 远程 MCP 工具 | `mcp.<server_id>.<tool_name>` |

- 旧 Workflow JSON 里写旧 ID 照常执行：`getExecutable/getCapability` 先查规范 ID，再查别名表。
- `registry.CAPABILITY_ALIASES` 是唯一映射源；新增能力只写规范 ID，自动生成反向别名。
- 兼容视图：`describeAll()` 返回 `{ capabilities, functions, builtins }`（`functions` = LLM provider、`builtins` = native provider，仅为旧客户端保留；分类不再存于注册表）。

## 4. 合同字段

旧：`{ id, boundary, effect, reversible, writes, timeoutMs, inputSchema, outputSchema, run, summary }`。

新（`src/core/contract.mjs` 归一化）：

```js
{
  id,                    // 规范 ID
  legacyIds: [...],      // 兼容别名
  boundary,              // 保留：执行期写边界规则（policy.mjs 真检查）
  effect, writes, reversible, // 保留：旧客户端读取
  provider: { type },    // native | llm | mcp
  effects: [...],        // pure / filesystem.read / filesystem.write / network / model.inference / external.read / external.write
  writeScope,            // none | run_staging | run_output | workspace
  idempotency,           // idempotent | non_idempotent | unknown
  approval,              // none | required | policy
  exposure,              // direct | workflow | internal
  timeoutMs, inputSchema, outputSchema, summary,
  execute,               // 统一实现入口（旧 run 字段仍存在并指向同一函数）
}
```

派生规则（缺省即可推断，显式给 `effects / exposure / idempotency / approval / writeScope` 时以声明为准并校验）：
- `boundary=observe|verify` → `effects=['filesystem.read']`（`effect=pure` 时 `['pure']`，`effect=net` 时 `['network']`），`writeScope=none`，`idempotency=idempotent`；
- `boundary=transform` → LLM provider 为 `['network','model.inference'], idempotency=non_idempotent`，否则 `['pure'], idempotent`；
- `boundary=produce` → `['filesystem.write']`，`writeScope=run_staging`，`idempotency=idempotent`；
- `boundary=commit` → `['filesystem.write']`，`writeScope=run_output`，`idempotency=non_idempotent`，`approval=policy`；
- `boundary=organize` → `['filesystem.write']`，`writeScope=workspace`，`idempotency=non_idempotent`，`approval=policy`；
- `exposure` 缺省：`generation.* / filesystem.* / document.extract / data.verify / data.verify_number` 为 `direct`；`text.*`（除 `text.diff`）与 `data.json.* / data.csv.* / data.array.transform` 为 `workflow`；`internal` 需显式声明；
- MCP provider 的 `idempotency / approval` 由工具注解与默认策略推导（非只读 → `approval=policy`；只读且带 `idempotentHint` → `idempotent`；否则 `unknown`）。

## 5. 配置与环境变量

- 新名优先：`AGENT_TOOLKIT_<NAME>`；旧名 `MY_WORKSHOP_<NAME>` 作为别名（新名非空时新名赢；两者都空时用默认值）。
- 涉及的变量：`DATA_DIR / WORKSHOP_DIR / PROGRAMS_DIR / READ_ROOTS / CONFIG / LLM_URL / LLM_BASE_URL / LLM_KEY / LLM_MODEL / LLM_THINKING / STEP_TIMEOUT_MS / RUN_TIMEOUT_MS / INPROCESS / WORKER / SCAN_ROOTS / MCP_CONFIG / UI_*`。
- 新增 `AGENT_TOOLKIT_MCP_CONFIG`（默认 `mcp-servers.json`，仓库根与工作区都查）：外部 MCP Server 清单，文件内不存明文密钥：
  ```json
  { "servers": [ { "id": "browser", "transport": "stdio", "command": "node", "args": ["..."], "env": { "TOKEN": { "source": "env", "name": "BROWSER_TOKEN" } }, "enabled": false } ] }
  ```
  Streamable HTTP：`{ "id": "...", "transport": "http", "url": "https://...", "headers": {...}, "enabled": false }`。

## 6. 数据目录兼容

- 默认数据根：`<仓库>/data`；`--workshop <dir>` 时：`<dir>/.agent-toolkit`（新）优先，没有但存在 `<dir>/.my-workshop` 时继续用旧目录（历史 run 可见）。
- 旧 run 目录形状不变：`<dataRoot>/runs/<runId>/{run.json, input/, logs/, staging/}`、`output/<runId>/`。`logs/`、`summary.json` 读写原样。
- `scripts/migrate-workshop.mjs` 提供**显式**迁移（默认只规划、不写）：复制旧数据到 `<workspace>/.agent-toolkit`，校验后保留旧目录不删。
- `workflows/` 与 `programs/` 都会被加载；`workflows/` 优先（同 id 覆盖）。
- 能力文件里的保留目录：`.agent-toolkit` 与 `.my-workshop` 都拒绝写入/移动/删除（organize 视为运行数据）。

## 7. MCP 接口

旧工具（保留同名）：`list`、`validate_program`、`acceptance`、`run_program`、`run_inline`、`wait`、`resume`、`status`、`compare`、`stats`、`inspect`、`result`、`cancel`、`recover`。

新工具（官方 SDK）：
- `capability_list` / `capability_get` / `capability_invoke`
- `workflow_list` / `workflow_validate` / `workflow_run` / `workflow_wait` / `workflow_status` / `workflow_inspect` / `workflow_result` / `workflow_resume` / `workflow_cancel` / `workflow_recover` / `workflow_compare` / `workflow_stats`

MCP Client 管理（CLI）：`agent-toolkit mcp list | status | tools <server> | call <server> <tool> <json> | refresh`。

## 8. 后续（不自动执行）

- 仓库改名 / 改 remote 不在本次范围；本地 `package.json` 已改为 `agent-toolkit`，GitHub 仓库改名与 remote 由用户决定。
- 历史数据迁移工具默认不运行；是否把现有工作区 `.my-workshop` 迁成 `.agent-toolkit` 由用户决定。


## 9. 第二轮修复（2026-12-15）

详见 `docs/ARCHITECTURE-AUDIT-2026-12-15.md`。要点：

- **MCP 工具信任**：`mcp-servers.json` 的 `servers[].tools.<name>` 本地策略（`enabled/trust/approval/idempotency/exposure`）；远程 Annotation 不再授予信任；未配置默认 `trust=unknown / approval=required / idempotency=unknown`；`tools` 表存在时未列出默认禁用（`allowUnlistedTools:true` 放开）。旧配置（无 `tools` 表）仍可加载，但工具默认严格（需要 `trust:"read_only"` 或 `approval` 才免审批）。
- **审批**：MCP `capability_invoke` 删除 `approved` 参数；审批只能来自可信运行环境（CLI `--approved`、宿主/测试注入的 Approval Provider、Workflow 默认本地策略）；无来源 fail closed；凭证绑定输入/能力/工作区/有效期、一次性防重放。旧调用方传 `approved:true` 不再有效。
- **Exposure**：直接调用只允许 `direct`；Workflow 允许 `direct|workflow`、拒绝 `internal`；`text.encode` 等 workflow 级能力不能再用 `capability_invoke`/`capability invoke` 直接调（旧测试已更新）。
- **MCP Workflow / Worker**：含 `mcp.*` 的 Workflow 交给 detached Worker 执行（`run.json` `exec:'worker'`），Worker 自己读 `mcp-servers.json` 重连；Capability Contract 不再含 manager 对象。
- **SDK v2**：`@modelcontextprotocol/sdk@1.32.2` → `@modelcontextprotocol/client@2.5.0` + `@modelcontextprotocol/server@2.5.0`（锁文件已更新）。
- **幂等/不确定结果**：`OUTCOME_UNKNOWN` 错误码；`resumeRun` 需 `acknowledgeUnknown`（CLI `--acknowledge-unknown`）。
- **MCP Client 安全**：`allowPrivateNetwork` 与 `allowInsecureHttp` 分离；DNS 解析检查；重定向逐跳检查；子进程环境隔离（`buildChildEnvironment`）；args/URL/错误脱敏；`allowedHosts` allowlist；`AGENT_TOOLKIT_MCP_ALLOW_PRIVATE_NETWORK` / `AGENT_TOOLKIT_MCP_ALLOW_INSECURE_HTTP` 环境变量供 Worker 使用。
- **命名**：`--workspace` / `AGENT_TOOLKIT_WORKSPACE_DIR` / `workspaceRoot()` / `src/core/workspace-identity.mjs` 成为主名；旧 `--workshop` / `WORKSHOP_DIR` / `workshopRoot()` / `workshop-identity.mjs` 保留兼容。
- **仓库清理**：`config.phone.json` 移出 Git 跟踪并加入 `.gitignore`（本地文件保留），新增 `config.phone.example.json`。
