# AGENTS.md — my-workshop

车间工具箱：把一次模型调用或一次文件操作做成带输入输出合同的单步能力，用 JSON 工序组合，在独立进程里跑完，产物可验收。改之前先读 README 与 `src/core/` 的分工，不要为了整洁重写 runner。

## 环境与依赖

- Windows 为主，Node 26，纯 JavaScript ES Modules（`.mjs`）。
- 零运行时依赖：只用 Node 内置模块。不加数据库、向量库、工作流框架、Python 服务。
- 持久化只用本地 JSON / JSONL；历史 run 的目录形状要兼容（`data/runs/<runId>/…`）。

## 结构与身份

- `src/core/registry`（能力/程序注册）、`policy`（boundary 与 effect 的真执行）、`validate`（schema 子集）、`runner`（run 生命周期）、`service`（对外唯一入口）。
- `src/capabilities/`：五个会调模型的函数（提示词在文件里）+ 内置动作。
- `programs/`：示例工序；工序是临时搭配，不沉淀成资产。
- `src/mcp.mjs` / `src/panel.mjs` / CLI 共享同一套 `service`；不要复制执行逻辑。
- `data/`、`temp/`、`config.json` 不入库；测试用 `MY_WORKSHOP_DATA_DIR` 指向临时目录。

## 不可破坏的运行时不变量

1. boundary 是执行期真规则：`produce` 只能写 staging，`commit` 只能写 output 或车间，
   `organize` 只能动车间内、且不许碰 `.my-workshop`；改能力必须同步 `policy`。
2. 步骤 id 会进日志文件名：id 只能是字母/数字/下划线/中划线/点/汉字，1–64 字，不能含 `..` 或路径分隔符。
3. run 身份是 `(数据根, runId)`：面板一个进程看多个车间，不能只用 runId 当键。
4. 步骤成功就立刻把输出落盘（临时文件 + rename）；`summary.json` 同样原子写。`recoverRuns` 不碰本进程还在跑的 run。
5. 取消是 run 级合作取消：写 `logs/cancel.json` 加 `AbortController`；**不按 pid 杀宿主进程**。取消请求（cancelling）与已取消（cancelled）是两回事。
6. `map` 不许跑 `commit` / `organize` 能力；每个元素走同一套重试规则；取消不记成 `MAP_FAILED`；用量要累计。
7. 文件写边界按真实路径判断（junction / 符号链接展开后再比）。这是路径校验，不是操作系统沙箱，别声称沙箱。
8. 对外只暴露程序级 MCP 工具（list / validate_program / run_program / run_inline / resume / status / inspect / result / cancel / recover），不要把每个能力都挂成工具。
9. 每条 run 默认交给独立 detached worker 进程（`src/core/worker.mjs`）：父进程只写 spec、spawn、拿 runId，
   自己不跑工序。程序或输入不能 JSON 序列化（getter / Proxy）时退回本进程跑，别让 worker 读残档。
10. `inspect` / `wait` 里的 `steps[].output` 是摘要（数组变「[N 项]」、长文本截断），
    顶层带 `outputDigest: true`；真值只能用 `result` 按步取。别把摘要当数据往下拼。
11. 同一路径的写必须走 `src/core/file-lock.mjs`（进程内串行 + Windows 瞬时错误有界重试）；
    不要在能力里各写一套。commit 优先改名/版本号，不默认覆盖。
12. 新增能力必须在 `service.summaryOf` 能取到一句话说明（能力自带 `summary` 或登记进表），
    否则 `list` 里就是空话，`test/list-discoverability.test.mjs` 会挂。

## 测试与报告

- 改完跑 `node --test`（等价 `npm test`），失败如实报，不许写「应该通过」。
- 新增行为配回归测试；模型协议用本地假端点，不打真实 API、不依赖在线 MCP。
- 协议字段（DeepSeek `reasoning_content`、`thinking.type` 等）要断言最终请求体，而不是只看中间变量。
- 未验证的改动不要当已验证；不确定就写清缺什么条件。

## 改法

- 只做被要求的事，不动无关文件；不进行无关重构。
- 不修改用户现有 `data/`、`config.json`、密钥；不在源码/日志/测试里写真实 key。
- 模型/上下文/附件这类花钱的行为，改完要说清默认值与覆盖方式。

## 界面改动必须实测（2026-12-13）

- 改 `public/`（HTML、JS、CSS）或任何影响界面的接口后，先跑 `npm run ui:check`：它起临时实例与无头 Edge（CDP），断言关键元素真的渲染出来。
- 需要点交互（发消息、队列、菜单、运行键）的，用调试浏览器（`browser` 技能，CDP 9225）实际点一次；只跑单测不算验过界面。
- 跑不了或没跑，报告里必须写「界面未验证」，不许用「代码通过」代替「功能可用」，也不许在开头写「全部完成」。
- `ui:check` 依赖本机 Edge；没有 Edge 就明说缺什么条件，不许跳过不提。
