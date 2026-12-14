# my-workshop

车间工具箱：把「一次模型调用 / 一次文件操作」做成带输入输出合同的单步函数（能力），
再由一组 JSON 步骤组成程序（工序），在一个独立进程里跑完，产出可验收的结果。

设计前提：**执行体独立于任何会话**。程序跑在 `node src/main.mjs run ...` 这个进程里，
会话（委员）只负责组工序、启动、看回执；杀会话不影响车间目录，也不影响已在跑的 run。

## 快速开始（第一次用先看这一段）

做完这八步，你会有一条自己跑通的工序；后面全是设计说明，可以回头再读。

**1. 需要 Node.js 20 以上（本机实测 26.13）。** 不需要 `npm install`：本工程零依赖。

```bash
node --version     # 应 ≥ 20
```

**2. 准备一个车间目录。** 车间＝一个有 `programs/` 或 `.my-workshop/` 的普通目录，不放仓库里也行：

```bash
mkdir -p C:/work/my-shop/programs/hello
```

**3. 写一条最小的工序。** `programs/hello/manifest.json` 和 `program.json`：

```json
{ "title": "复制一段文字到文件" }
```

```json
{
  "steps": [
    { "id": "read", "capability": "read-file", "input": { "path": "$input.from" } },
    { "id": "save", "capability": "write-file", "input": { "path": "$input.to", "base64": "$steps.read.output.base64" } }
  ]
}
```

`$input.<字段>` 是这次运行的输入，`$steps.<前面步骤 id>.output.<字段>` 是上游输出；
步骤只能引用它前面的步骤。保存时后端会用与运行同一套校验过一遍。

**4. 启动面板。**

```bash
node src/panel.mjs                 # 默认只扫仓库自身与桌面
```

浏览器打开 `http://127.0.0.1:8791`。

**5. 让自己的车间出现在列表里。** 面板不会翻整块硬盘。二选一：

```bash
# A. 环境变量（分号分隔多个根目录，往下扫 3 层）
MY_WORKSHOP_SCAN_ROOTS="C:/work;C:/agent" node src/panel.mjs
```

```json
// B. 仓库根的 workshops.json（手写清单，给了就优先于自动扫描）
[ { "name": "我的车间", "path": "C:/work/my-shop" } ]
```

只想看一个车间：`node src/panel.mjs --workshop C:/work/my-shop`。
面板开着时新建的车间，点右上角「刷新」就会重新扫一遍，不用重启。

**6. 跑一次。** 先在车间目录里放一个 `in.txt`（`read-file` 默认只读车间内的文件；
要读车间外的目录，在面板「设置 → 读根」里加上，或设环境变量 `MY_WORKSHOP_READ_ROOTS`）。
左边点 `hello`，中栏填 `from`＝`in.txt`、`to`＝`out/a.txt`（写到 staging 里的相对路径），
点右下角圆键（或 `Ctrl+Enter`）。

**7. 看结果。** 运行结束后中栏会出现成品区、交付文件行和这次的输入。
成品在 `data/output/<runId>/`，过程写在 `<车间>/.my-workshop/runs/<runId>/logs/`。

**8. 失败、取消、续跑。**

- 失败：红框里写清是哪一步、什么错、以及「按回执续跑」按钮——已成功的步骤不会重跑。
- 取消：运行中按方块键（或 `Esc`）。已跑完的步骤保留，状态先显示「正在停止」，确认停下才变「已取消」。
- 续跑：`node src/main.mjs resume <runId>`，或面板上那个按钮。

命令行同样能跑（不启动面板）：

```bash
node src/main.mjs list                                   # 看有哪些能力与工序
node src/main.mjs run hello '{"from":"in.txt","to":"out/a.txt"}'
node src/main.mjs inspect <runId>
```


## 目录

```
src/core/        registry（能力/程序名册）、policy（边界与效果）、validate（schema）、runner（执行）、service（对外入口）
src/capabilities/ 十四个内置能力
programs/        程序（工序）：一个目录一个程序，manifest.json + program.json
data/runs/<runId>/    input/ staging/ logs/ run.json
data/output/<runId>/  成品区
```

`data/` 是运行产物，已 gitignore。

## 能力合同

每个能力必须声明：

| 字段 | 取值 | 作用 |
|---|---|---|
| `boundary` | `observe` / `transform` / `produce` / `verify` / `commit` / `organize` | 准不准写、准写哪个目录 |
| `effect` | `pure` / `fs` / `net` | 碰不碰文件/网络；与重试、计量有关 |
| `writes` | boolean | 必须与 boundary 自洽 |
| `reversible` | boolean | 效果能不能撤销（commit 一律 false） |
| `timeoutMs` | 正整数，可选 | 单步超时，缺省 300s |
| `inputSchema` / `outputSchema` | 本工程支持的 schema 子集 | 调用前后各校验一次 |

边界规则（执行期真的会挡）：

- `observe` / `transform` / `verify` 不许写。
- `produce` 只能写 `ctx.stagingDir`。
- `commit` 只能写 `ctx.outputDir`，或（给了 `to` 时）`ctx.workshopDir` 之内；effect 必须是 `fs`。
- `organize` 只能动 `ctx.workshopDir` 之内（搬动 / 进回收站 / 撤回），且**不许碰** `.my-workshop` 自身；
  它是为「整理工作区」单独定义的一档，不是给命名凑数：语义是先定好的
  ——可恢复（进回收站，不永久删）、不碰本次运行的 input/staging/logs、目录删除要显式 `recursive`。

**重试规则**：`commit` 与 `organize` 不可重复执行（重复交付就是覆盖成品，重复搬动就是再搬一次），
其余能力遇到 `error.retryable === true` 补一次尝试。这两类也不允许放进 `map`。
`commit` 重复就是覆盖成品，所以它永不重试。

## 五个基函数

一步工作拆到底只有五种信息流动：

| 基函数 | 干什么 | 确定 | 要模型 | 对应 |
|---|---|---|---|---|
| 取 | 世界 → 数据 | 是 | 否 | 动作 `read-file` |
| 化 | 数据 → 数据 | 是 | 否 | 动作 `decode-text` / `encode-text` / `fill-template` / `strip-fence` / `split-lines` |
| 判 | 数据 → 裁决 | 机械确定、模型判不确定 | 可选 | 动作 `verify-data` + 函数 `judge` |
| 生 | 数据 → 新数据 | 否 | 是 | 函数 `extract` / `draft` / `draw` / `animate` |
| 交 | 数据 → 世界 | 是 | 否 | 动作 `write-file` / `promote-file` |

**函数与动作的界线**：函数＝内含一次模型调用的工人（只有五个），由委员挑；动作＝执行器的读写/编码/拼接，不占工人名额。工序里两者都写，但只有函数需要「挑」。

高级函数（提炼、成稿、验收、比对、汇总、校对）都是这五个的固定搭配。
（这套划分的推导笔记留在作者本地，不随仓库发布。）

## 提示词写在函数里

每个「生」和「判」的函数都是一个独立文件，系统提示词写在这个文件里，是函数本体的一部分：

| 函数 | 文件 | 提示词管什么 | 调用方只能给 |
|---|---|---|---|
| `extract` | `src/capabilities/extract.mjs` | 提炼契约：一行一条、保留数字术语、不许补写 | `material` / `focus`（本次口径）/ `maxPoints` |
| `draft` | `src/capabilities/draft.mjs` | 成稿契约：只输出正文、只用输入事实、按骨架 | `materials` / `skeleton` / `audience` / `maxChars` |
| `draw` | `src/capabilities/draw.mjs` | 作图契约：合法 SVG、解剖结构、遮挡关系 | `scene` / `width` / `height` / `style` |
| `animate` | `src/capabilities/animate.mjs` | 动画契约：必须真的在动、运动要有物理含义 | `scene` / `width` / `height` / `seconds` / `loop` |
| `judge` | `src/capabilities/judge.mjs` | 判定契约：逐条对齐清单、不放宽、只给理由 | `subject` / `rubric` |

没有 `prompts/` 目录，也没有 `base` 参数：函数本身就是一个文件，提示词和代码在一起。
所以「同一函数在工序里重复调用」是正常的：三个提炼就是三个 `extract` 步骤，
`focus` 不同（教材要求 / 历史习惯 / 实测数据），代码与契约完全同一份。

## 函数关系图

`FUNCTIONS.svg`（同目录有 `FUNCTIONS.png`）：五个基函数分组、十一个函数一框一个、
箭头表示「谁消费谁的输出」。生成脚本在 `temp/gen-functions-svg.mjs`，改完函数后重跑它。

## 函数（工人）与内置动作

**函数（要模型，委员挑）**：`extract` / `draft` / `draw` / `animate` / `judge` 五个。
**内置动作（不调模型，执行器的语法）**：其余全部。动作不占工人名额，但工序里照样要写——没有它们，模型步骤之间无法交接。

一个能力只有在工序里有消费者才算资产。当前完整链条（没有死端）：

```
read-file --base64--> decode-text --text--> extract --text--> encode-text --base64--> write-file --staging--> promote-file
```

| id | boundary | effect | 说明 | 谁消费它的输出 |
|---|---|---|---|---|
| `read-file` | observe | fs | 任意文件读成 base64 + bytes + sha256 | `decode-text` / `write-file` |
| `decode-text` | transform | pure | base64 → 文本；非法 UTF-8 抛 `NOT_UTF8` | `extract`（material） |
| `extract` | transform | net | 把材料压成要点；给了 `schema` 就是结构化抽取，输出 `data`（解析并校验过的 JSON） | `draft` / `encode-text` / `verify-data` |
| `draft` | transform | net | 把材料排成成稿，提示词写在函数里；超过 `maxChars` 自动重写一次 | `encode-text`（text） |
| `draw` | transform | net | 画一张 SVG（原样文本，剥壳交给 `strip-fence`），提示词写在函数里 | `strip-fence` / `encode-text` |
| `animate` | transform | net | 画一张带动画的 SVG（SMIL / `@keyframes`），参数：画布、时长、是否循环 | `strip-fence` / `encode-text` |
| `encode-text` | transform | pure | 文本 → base64，与 `decode-text` 对称 | `write-file`（base64） |
| `write-file` | produce | fs | 写入 staging（staging 外的路径一律拒绝，junction 也带不出去） | `promote-file`（staging 路径） |
| `promote-file` | commit | fs | 把暂存区的文件交付出去：默认落 `output/<runId>/`，给了 `to` 就落车间根下的指定位置 | 程序出口 / 验收 |
| `fill-template` | transform | pure | 把值填进 `{{名字}}` 模板，缺值直接报错；数组按行拼接，对象按 JSON | `draft`（materials 组装） |
| `strip-fence` | transform | pure | 剥掉代码块围栏，按标记截出指定段；处理「生」产出的原样文本 | `encode-text` / `verify-data` |
| `split-lines` | transform | pure | 文本 → 条目数组（去空行、去项目符号） | `extract` 之后的筛选 / `draft` 的 materials |
| `list-dir` | observe | fs | 在工作区内发现文件：`depth`、`types`、`match`（通配/子串）、`limit`+`offset` 分页；返回相对路径/类型/大小/修改时间；默认跳过 `.my-workshop`、`node_modules`、`.git`；越界一律拒 | `extract-document` / `read-file`（发现后按路径读） |
| `extract-document` | observe | fs | PDF / DOCX / XLSX → 结构化文本。DOCX 给标题层级、段落、表格；XLSX 每张表单独一节、识别表头、给合并单元格；PDF 按页给文本。扫描件报 `scanned=true`、`extractable=false`，不伪装成功 | `draft` / `verify-data` / `judge` |
| `append-file` | produce | fs | 往本次运行 staging 追加（不覆盖）；`text` 与 `base64` 二选一；`newline` 可选；同路径进程内串行；返回前后字节数与整文件 sha256 | JSONL / 日志 / 逐步累积 |
| `diff-text` | transform | pure | 两段文本的统一 diff：增/删/改行数、逐行带行号、`maxLines` 截断标识；`normalizeNewlines` 才把 CRLF 与 LF 当相同 | 改完文档或配置后的机械自查 |
| `json-get` | transform | pure | 按 JSON Pointer（`/a/b/0`）或点路径（`a.b.0`）取字段 | 读结构化上游输出 |
| `json-set` | transform | pure | 按同样路径 `set` / `create` / `delete`，操作类型必须显式；不执行任何表达式 | 改配置 / 拼结构化请求 |
| `csv-parse` | transform | pure | 真 CSV 解析：引号转义、字段内逗号与换行、BOM、空值；列数不一致如实报 `raggedRows` | `array-transform` / `draft` |
| `csv-build` | transform | pure | 二维数组或对象数组 → CSV，需要时加引号；`bom` 选项对 Excel 友好 | `write-file` / `append-file` |
| `array-transform` | transform | pure | 过滤（eq/ne/gt/gte/lt/lte/contains/startsWith/endsWith/in/exists/empty，支持 all/any）、排序（稳定、数字按数值）、去重、`select` 投影、`limit` | `draft` / `csv-build` |
| `move-path` | organize | fs | 工作区内移动文件/目录；越界、指向 `.my-workshop`、搬进自己子目录都拒；同名默认改名 `-v2`，可 `onConflict=fail/overwrite`（覆盖前备份） | 产物整理 |
| `delete-path` | organize | fs | 默认进 `.my-workshop/trash/<runId>/` 并写清单（原路径、时间、哈希、来源运行）；目录要显式 `recursive`，支持 `dryRun` | 清理 + `restore-path` |
| `restore-path` | organize | fs | 按 runId（或 trashPath）+ relativePath 从回收站搬回原位；原位置有东西时存成 `.restored` 不覆盖 | 撤销 `delete-path` |
| `verify-data` | verify | pure | 拿已读进来的数据做机械校验（字节数 / 字符数 / sha256 / 包含 / 排除 / 等于 / 正则 / JSON 结构），不过就抛 `VERIFY_FAILED`；给 base64 也能验文本项 | 工序出口的验收步（前面接 read-file / decode-text） |
| `judge` | verify | net | 按验收清单逐条判成品，可带 `reference`（参考材料）判「是否来自原文」；任一条不过抛 `JUDGE_REJECTED` | 工序出口的语义验收步（字数/包含这类机械项交给 verify-data） |

不注册任何「只给 agent 看一眼」的能力：agent 自己有 `ls` / `read` 之类的工具，
工具箱不为「看目录」这类动作占用一个工人名额。

也不注册「万能」能力（`run-command` 这种 shell 口子）：一个能执行任意命令的工人
会让其余工人全变成摆设，工序也就没有合同可验了。要施工就按动作命名，
一个动作一个能力（例如「替换文本」「应用补丁」「跑这组测试」），各自带输入输出合同。

### 为什么不提供 run-check（受限测试执行）

需求是「对生成的代码跑 npm test / 静态检查」。评估结论：**当前不具备可靠隔离，暂不实现**。
理由是硬的，不是保守：

1. 命令白名单挡不住任意执行。`npm test` 跑的是 `package.json` 里的 `scripts`，那是项目里可改的文本；
   `npm run ui:check` 同理；任何静态检查器都会读项目目录里的配置文件。换言之「命令由工作区配置提供」
   在语义上就等于「执行工作区里写什么就跑什么」。
2. 没有可依赖的进程隔离。本机是单用户 Windows，没有容器、没有沙箱、没有 Job Object 级别的限制；
   子进程能读环境变量（含密钥）、能联网、能写工作区外的任何用户可写目录。
   「限制环境变量」只能挡住我们自己传过去的变量，挡不住它去读 `~/.npmrc`、`%APPDATA%` 里的凭据。
3. 进程树取消与超时可以做（`taskkill /T`、AbortSignal、stdout/stderr 落盘），但这只解决「跑多久」，
   不解决「跑什么」。把它做成一个「受限」接口，会让调用方误以为它受控——那比没有更危险。

如果将来要加，前提得先满足其中一条：有可用的 OS 级隔离（独立用户 + 只读挂载 + 断网），
或者把被检查的对象限制成「我们自己生成的单文件、由固定解释器执行、带固定超时与内存上限」。
在此之前，需要测试的场合请把测试步骤写在工序外，或由用户在本机确认后手动执行；
工序本身只做「产出代码 + 机械验收（`verify-data` / `diff-text`）」。

### judge → revise → judge 的有界编排

语义验收不过时想要「改一版再判」，目前**不做成 runner 语法**（不引入条件分支或 repeat 循环）。
理由：条件分支与循环一旦进了执行器，最大次数、状态可观察、取消中途都要同时做到，否则就是一个
能无限循环的黑箱。现在的做法是显式两步，调用方自己控制次数：

1. 跑「产出 + judge」拿到 `JUDGE_REJECTED`（错误里带哪几条不过、为什么）；
2. 用 `resume` 从失败步续跑一版新参数（`resume` 只重跑失败步及之后的步，前面已成功的继承）；
3. 再判一次。要不要再来一轮由调用方决定——Agent 能在 `inspect` 里看到每轮状态，也能随时 `cancel`。

这样「重试几次」是调用方的显式决定，不是执行器暗地里转圈；每一轮都有独立的 run 记录可回看。

## 程序的引用规则

- `$input.a.b`：程序输入。打不中就当这个可选参数没给（继续跑）。
- `$steps.<id>.output.a.b`：**只能**读前一步的 output。步骤名拼错、字段名写错、
  拿 `$steps.x.status` 这类运行元数据，都会在调用能力之前直接失败（`REF_UNRESOLVED`，
  错误里列出该步输出的可用字段）。不这么做的话，一个写错的字段会被静默丢掉，
  然后由一个不相干的能力报一个不相干的错，或者把字面量当数据写进成品。
- 步骤按数组顺序执行；任一步失败，后面的步骤记 `skipped`。
- **提交时就校验引用**：步骤 id 不存在、字段不在该能力的 outputSchema 里，`startRun` 直接拒绝
  （`PROGRAM_REF_UNRESOLVED`，带步骤位置），不分配 runId、不跑任何一步；
  嵌套路径（`output.base64.nope`）静态查不出，仍在运行时由 `REF_UNRESOLVED` 兜住。

## 续跑（resume）

一条 20 步的工序跑到第 15 步因为一个参数写错失败，重跑整条要再烧 15 次模型调用。
续跑把已经成功的步骤原样继承，从第一个没成功的步骤接着跑：

```sh
node src/main.mjs resume run-20261210-009
node src/main.mjs resume run-20261210-009 --patch '{"check":{"expect":{"minChars":10}}}'
```

- 生成**新的 runId**，旧 run 不动（审计链不断）；新 run 的 `summary.resumedFrom` 指向旧 run。
- 继承的步骤在 summary 里带 `inherited: true`，没有 `attempts`（证明没重新执行）。
- `patch` 按步骤 id 浅合并输入，只影响这一次续跑，不会改旧 run 的 `program.json`。
- 继承只搬 `succeeded` 的步骤；断点之前的步骤必须在两边按位置对得上（`RESUME_MISMATCH`）。
- 大输出（>2KB 落盘的）会从旧 run 目录还原，不依赖内存。

MCP 里对应 `resume {runId, patch?, waitMs?}`，返回新 run 的回执。

## 状态与事件

run 状态：`pending → running → succeeded | failed | cancelled`。
进程意外消失的 run 由 `recoverRuns()` 补成 `abandoned`（有 `logs/cancel.json` 时补成 `cancelled`）。

### 失败回执（`summary.failure`）

失败的 run 除了逐步骤状态，还多一段 `failure`，用来直接决定下一步，不用翻日志：

| 字段 | 是什么 |
|---|---|
| `step` / `capability` / `status` | 哪一步、哪个能力失败（`cancelled` 也走这一段） |
| `code` / `message` | 错误码与原错误串，一字不改 |
| `attempts` | 实际跑了几次（可重试的能力会补一次） |
| `input` | 该步 **解析后** 的输入摘要：超过 160 字的字符串只报字数，数组只留前三项，嵌套只两层 |
| `hint` | 按错误码给一句能动手的话（表在 `src/core/hints.mjs`，与 MCP 的 `errorHint` 同一份） |
| `resume` | 一条能直接粘的续跑命令，`--patch` 已填好这步的输入 |

```json
"failure": {
  "step": "check", "capability": "verify-data", "code": "VERIFY_FAILED",
  "message": "VERIFY_FAILED:minChars",
  "input": { "expect": { "minChars": 999999 } },
  "hint": "校验没过；先分辨是被验的数据不对，还是期望值写错——两样都报这一条",
  "resume": "node src/main.mjs resume run-20261213-001 --patch '{\"check\":{\"expect\":{\"minChars\":999999}}}'"
}
```

边界：`input` 是摘要不是备份，拿它续跑前先确认长文本字段还对不对；
`hint` 只是提示，不会替你判断到底该改数据还是改期望。

`logs/events.jsonl` 每行一个事件，带 `seq / at / stepId / capability / status`，
尝试与耗时可查：`attempt`、`durationMs`；失败带 `error` 与 `errorCode`（如 `SCHEMA_INVALID`）。
`summary.usage` 汇总所有自报 usage 的步骤（`extract` / `draft` / `draw` / `judge`）；不叫 cost——别的步不报 token，
不代表它们不花时间与算力。
单步输出超过 2 KB 时挪到 `logs/steps/<序号>-<id>.output.json`，`summary.json` 只留
`{ elided: true, bytes, sha256, ref }`，`getResult` 会自动还原。

## 车间与隔离

一个车间＝一个进程，没有共享模式：

```sh
node src/main.mjs --workshop C:/projects/A run <programId> '<inputJson>'
```

`--workshop` 把数据根指到 `<车间>/.my-workshop`、程序根加上 `<车间>/programs`，
并把车间路径记进 `run.json` 与 `summary.json`。两个车间就是两个进程、两个数据根，
内存与目录都不共享；进程内每次 run 另有自己的 `staging/`、`logs/`、`output/`。

程序根是「全局工装库 + 车间本地」两级：同 id 时车间本地覆盖全局，改工装不影响别的车间。

## 执行正确性与恢复（2026-12-13）

- run 身份是「数据根 + runId」：面板一个进程看多个车间，两个车间各自从 001 开始也不会串读、串取消。
- 步骤成功就立刻把输出落盘：`logs/steps/<序号>-<安全id>.output.json`（临时文件 + rename，原子写）。
  `summary.json` 同样原子写；进程崩在半路时，已完成步骤的输出还在盘上。
- 步骤 id 只允许字母、数字、下划线、中划线、点、汉字，1–64 字，不能含 `..` 或路径分隔符——
  它会进日志文件名，不能让 id 决定物理路径。归档路径写前再按真实路径校验一遍。
- `recoverRuns` 不碰本进程还在跑的 run；`summary.json` 损坏（半截 JSON）按缺失处理，重新合成。
- 取消是 run 级合作取消：每步开始前查 `logs/cancel.json`、`cancelRun` 触发该 run 的 `AbortController`。
  **不再按 pid 杀进程**——那个 pid 可能是同时承载多条 run 的 MCP/面板宿主。返回值区分：
  `cancelRequested`（请求已发出）/ `cancelled`（确认停下，`status=cancelled`）；拿不准就报 `cancelling`，让调用方去 `inspect`。
  不响应 `AbortSignal` 的能力无法被强制停下，这是已知边界。
- `map`：禁止跑 `commit` 能力（重复就是覆盖成品）；每个元素走同一套重试规则；取消不记成 `MAP_FAILED`；
  每个元素的 `usage` 都累计进 summary；失败保留元素下标与错误码。
  进度是逐元素的：开始即 `running` 并给出 `progress`，每个元素发 `element_started` / `element_succeeded` / `element_failed`（带下标、耗时、错误码），重试时另外发 `element_retry`（第几次失败、下一次尝试、原始错误），
  `inspect` 能直接看到已完成/成功/失败计数；并发度用步骤级 `concurrency`（1–32）或运行配置 `mapConcurrency`，默认 4，结果顺序不因并发改变。
- 交付（`promote-file`）遇到同名文件默认不覆盖：换成 `name-v2`，并在回执里给 `renamed`/`requestedPath`；
  `onConflict: "fail"` 直接报错；`overwrite: true` 先备份成 `.name.bak-时间戳` 再覆盖，回执给 `backup`。

## 验收模板（2026-12-13）

- MCP 工具 `acceptance`：不给 `type` 就列五类模板（`code`、`literature`、`data`、`document`、`image`）；给了 `type` 与 `subject` 就返回可直接接在成品之后的 `verify-data`（机械校验）与 `judge`（语义评审）步骤。
- `subject` 写成品字段引用（如 `$steps.draft.output.text`）；图片类可传 `field:"base64"`；`reference` 给原文引用时 `judge` 会对照它判。
- 模板里的 rubric 是可判的句子；机械项只查能机械查的（冲突标记、字数、JSON 合法、字节下限），不假装能判「写得好」。
- `validate_program` 现在会提醒 `COMMIT_BEFORE_VERIFY`：有 `promote-file` 但前面没有 `verify` 步骤时给出警告（不拦历史工序）；面板在启动前会因此弹一次确认，确认后才跑。

## 车间统计（2026-12-13）

- MCP 工具 `stats { days }`：最近 N 天按能力与按模型聚合——步数、成功／失败／取消、平均耗时、平均重试次数、token、按天运行数、常见错误码。只读运行摘要，不重跑。
- 面板接口 `GET /api/w/<车间>/stats?days=7` 给同一份数据。
- 模型维度只统计「输出里带 `model`」的步（五个工人都会写），执行器动作没有模型可算。
- 统计是派生数据，删掉 `data/` 里的运行目录就没了，不做持久缓存；窗口默认 7 天。

## 任务级模型角色（2026-12-13）

工人在工序里可以按角色选模型，而不是把模型 id 写死：

```json
{ "llm": { "url": "...", "model": "默认模型", "roles": { "extraction": "抽取模型", "judge": { "model": "评审模型" } } } }
```

- 七个角色：`general`、`reasoning`、`coding`、`vision`、`long_context`、`extraction`、`judge`；`draft`、`extract`、`judge`、`draw`、`animate` 的输入都接受 `role`。
- 显式 `model` 优先于 `role`；角色没配报 `MODEL_ROLE_UNSET` 并列出可用角色；角色名写错报 `MODEL_ROLE_UNKNOWN`。
- my-agent 派来的实例会带 `MY_WORKSHOP_LLM_BASE_URL`、`MY_WORKSHOP_LLM_MODEL`、`MY_WORKSHOP_LLM_KEY` 与 `MY_WORKSHOP_LLM_THINKING`（JSON：`level`、`thinking`、`reasoning_effort`）；工人按这些发请求，不再读本机 `config.json` 的 llm。手动开的面板不带这些变量，照旧用自己的配置。
- 角色只在配置里挑模型，不做自动路由：上游不可用就按原来的错误报，不悄悄换一个能力不兼容的模型。

## MCP

`src/mcp.mjs` 是 stdio MCP 服务，暴露程序级动词，不把单个工人挂成工具：

| 工具 | 作用 |
|---|---|
| `list` | 列出车间、程序、能力（含 schema） |
| `run_program` | 按程序 id 启动；默认等最多 30 秒（`waitMs`，上限 360000），跑完就回执 |
| `run_inline` | 运行时提交 `{id?, steps}`；同样默认等 30 秒 |
| `resume` | 续跑一次失败的运行：已成功的步骤原样继承，从断点接着跑；`patch` 可改失败步的输入 |
| `validate_program` | 编译期检查：格式、实例、能力、引用与类型、map 限制、副作用与最终输出字段；不执行、不建 run |
| `status` | 车间总览：最近 N 次运行的状态与步骤（本进程里正在跑的 run 也会列出来） |
| `wait` | 等一次运行结束：本进程走完成通知，别的进程按退避读盘，不空转；超时报 `timedOut` 与当前进度 |
| `inspect` | 查看运行状态与步骤摘要（默认只给状态、耗时、错误、输出大小；`verbose:true` 才给全文） |
| `result` | 取结果：默认最后一步，给 `stepId` 只取那一步 |
| `cancel` | 请求取消（不杀宿主）：看 `cancelRequested` 与 `cancelled` 的区别，确认停下用 `inspect` |
| `recover` | 补遗留运行摘要 |

启动：`node src/mcp.mjs`（stdio）。my-agent 的 MCP 目录里已经把它注册成 `my-workshop`，工具名是 `mcp__my-workshop__<tool>`。

- 工具带 `annotations`（`readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`）：查询类与启动/取消分开。
- 返回同时给文本（兼容老客户端）与 `structuredContent`；错误是 `{ok:false, error:{code, message, retryable, hint}}`，不用从字符串里猜。
- 同步等待默认 30 秒、上限 60 秒（Pi 的 MCP 请求默认 60 秒超时）；跑不完就拿 `runId` 去 `inspect`。
- JSON-RPC 通知（没有 id）不回包；`initialize` 只回协商得到的受支持版本。

## my-workshop 面板（人也能用）

车间不只能给 agent 用，人也能直接看：`src/panel.mjs` 是一个本地 web 面板，只开在 `127.0.0.1:8791`，
与命令行、MCP 共用同一套 `service` 动词，不新增执行逻辑。

```sh
node src/panel.mjs                                  # 用本项目自己的 programs/ 与 data/
node src/panel.mjs --workshop <车间目录> --port 8791  # 绑一个车间：程序读 <车间>/programs，数据写 <车间>/.my-workshop
```

面板是前台进程：**关窗即停**。想双击启动，自己做一个指向 `node src/panel.mjs` 的快捷方式即可；已经在跑时再启动一次会因为端口被占直接退出。

### 界面的三样东西

一个车间＝一个目录（数据在它的 `.my-workshop`），一个车间里有若干工序（`programs/<id>/`），
一条工序跑一次就是一次运行。界面按这个结构分两屏，术语也只有这三个：

| 屏 | 内容 |
|---|---|
| 工作区控制台 `/` | 数字卡（车间、工序、今日运行、今日失败）＋ 搜索（车间名、路径、工序 id）＋ 车间方框（状态点、路径、工序预览、N 条工序 · M 次运行）＋ 最近运行＋ 运行状态 |
| 车间页 `/w/<车间>/p/<工序>` | 侧栏是这家车间的工序列表（工装在前、只在运行存档里的标「档」）；中栏是这条工序的运行记录，**一次运行＝一段对话**：输入气泡 → 步骤（可展开看输入输出）→ 成品 → 交付路径 → 时间、步数、耗时、token |

界面形状照 my-agent 的委员页（同一套 `side`、`head`、`crumb`、`turn`、`u-bubble`、`steps`、`result`、`live` 类名与纸面配色），
但版面按车间的实际结构写，不是把委员页的控件搬过来：

- 侧栏 280（可拖动 208–420，双击复位，宽度记在 localStorage）、头部两条：面包屑 + 刷新，下面常驻两行实时区（在跑第几步／路径与运行数）；
- **输入区默认是表单**：字段从工序步骤里的 `$input.*` 反推（`src/core/program-inputs.mjs`），
  上次跑过的真实类型优先，其次按键名猜（`maxChars`、`maxPoints` 这类按数字，`skeleton` 不会被误判成数字）；
  字段是整值透传时（`{path: "$input.from"}`），说明与必填写明直接取那个能力的合同，必填会标 `*`，
  缺了必填点发送不会起跑，先提示还差哪几个；
  字段超过 4 个先露 3 个，给一个「展开全部 N 个字段」；按钮「沿用上次输入」「清空」在下面那排；
  数组字段（如验收清单）用「一行一条」的文本框，整段 JSON 数组也收；
  有嵌套字段（`$input.limit.total`）或对象字段时点「写 JSON」切整段编辑；
- **从「最近运行」点一条**会直接定位到那一次并高亮（比最近 8 次更早的也会留在列表里，直到换工序），
  每条运行下面的 meta 行有「沿用这次输入」，把那次输入填回输入区改一改就能再来一次；
- 步骤行会标 `×N 项`（这一步用了 map）、`试了 N 次`（重试过）、耗时与状态；
- **每条运行下面有「沿用这次输入」**：把那次运行的输入填回输入区（不直接跑），改一两个字段就能再来一次；
- **刷新分两种**：页面上的自动刷新只拉状态；点「刷新」是硬刷新，会重扫目录、重装工序表，并把进程已经没了的运行补成「进程没了」；
- **成品区挑最值得看的那份输出**：正文类能力（draft、extract、judge、fill-template 等）的 `text` 直出，
  `<svg>` 给一张预览图（draw、animate 的产物），结构化输出用等宽块，超过 2KB 落盘的给「读取完整输出」按钮；
  读写文件那几步不进成品区，单独一行「交付文件、暂存文件（还没交付）」＋ 复制路径；
- **失败回执**带码、原串、人话提示、`按回执续跑`与`复制续跑命令`；运行中那个圆键变成方块，点它就是 `cancel`；
- 手机（≤768px）侧栏收成抽屉（☰ 拉出、遮罩点掉、选完工序自动收起），Ctrl+K 聚焦搜索、Esc 关抽屉、Ctrl+Enter 运行。

### 接口

面板只多这几个只读接口，执行仍然全走 `service`：

| 接口 | 作用 |
|---|---|
| `GET /api/console` | 车间清单 + 最近运行 + 今日读数 |
| `GET /api/w/<车间>/overview` | 车间详情：工序清单（含来源与最近一次）、最近 60 次运行（含每次的输入） |
| `GET /api/w/<车间>/program/<工序>` | 一条工序的步骤、要人给哪些输入、上次输入 |
| `GET /api/w/<车间>/run/<runId>?verbose=1` | 一次运行的完整步骤输出（成品区要用全文，不能拿被截到 200 字的摘要顶） |
| `POST /api/w/<车间>/{run,resume,cancel}` | 起跑、续跑、停止 |

`listRuns` 现在也报本进程里**正在跑**的 run（以前没有 `summary.json` 就跳过，刚点完运行列表里反而看不到它）。

### 不写清单的车间

面板默认只扫仓库自身与桌面，见到 `.my-workshop` 目录（或本工具自己的 `data/runs`）就算一个车间；
要扫别的根目录就设 `MY_WORKSHOP_SCAN_ROOTS`（分号或逗号分隔，往下最多三层）。
**一个车间就是一个目录，运行数据在那个 `.my-workshop` 里**，程序在 `<车间>/programs`（没有自己的程序时，全局 `programs/` 也能用）。
侧栏只列「本车间的工序」＝本车间 `programs/` 里自己的，加上只在这家车间跑过的工序 id（按存档重跑）；别的车间的不混进来。
每处理一个车间都会按「全局库 + 该车间」重新装一次工序表（`service.reloadPrograms()`），不会把 A 车间的同名工序当成 B 的。

```
node src/panel.mjs                        # 自动发现所有车间
node src/panel.mjs --workshop <车间目录>   # 只看这一个
```

**能做什么**：看所有车间、看每条工序的运行记录、按表单或 JSON 跑一条工序、停止正在跑的、按失败回执续跑、按存档重跑内联工序。

面板会在选工序时先给「执行前预览」：几步、几次模型调用（map 标「至少」）、几步写盘、几步不可逆交付、最后一步产出哪些字段；预检不过就在输入区直接标出原因并禁用运行键，不用等花了钱才发现工序有问题。预览与真正跑用的是同一份 `validateProgram`。

面板的写请求校验 `Origin` 与 `Host` 同源、请求体上限 2MB、不是合法 JSON 直接 400；`/api/w/<车间>/raw/<runId>/<路径>` 与静态文件都按真实路径判断包含关系（run 目录里的目录链接带不出去）。面板只监听 `127.0.0.1`，不提供登录体系。
还不能做：工序编辑、把成品交付到车间根（要 `promote-file` 的 `to`，目前只能命令行或 MCP）、多份成品并排比；
面板只开在 `127.0.0.1`，没有鉴权（同机任何人都能通过它起 run）。

> 改了 `src/panel.mjs`（服务端）要关窗重开一次才生效；只改 `public/` 下的静态文件刷新页面就行。
> 服务端还是旧版时前端会退到「整段 JSON」并在输入区写明原因，不会整页报错。

## 暴露给 agent

对外只暴露**程序级**动词，不把单个工人直接挂出去：

- `list`：现有程序与能力清单
- `run`：执行一条工序（返回 runId，可轮询）
- `inspect`、`getResult`：看状态与结果
- `cancel`：跨进程取消
- `recover`：补遗留 run

工人是工序内部的资产，不是给 agent 手点的工具。MCP 接入时按同一张动词表映射，
不额外暴露 `write-file`、`promote-file` 这类有副作用的工人。

## CLI

```sh
node src/main.mjs list
node src/main.mjs run <programId> '<inputJson>' [--timeout ms] [--step-timeout ms]
node src/main.mjs run --program <file|-> '<inputJson>'   # 运行时提交一整份程序（- 读 stdin）
node src/main.mjs resume <runId> [--patch '<json>']   # 从失败那一步接着跑（继承已成功的步骤）
node src/main.mjs inspect <runId>
node src/main.mjs cancel <runId>      # 跨进程：写 cancel.json，再按 run.json 的 pid 结束进程
node src/main.mjs recover             # 补遗留 run 的摘要
node src/main.mjs config              # 看模型配置（密钥只报有没有、多长）
```

退出码：`run` 成功 0，失败 1。

`run --program` 就是主任自由组合工人的入口：交一份 `{ "id": "...", "steps": [...] }`，
服务校验后直接执行，并把这份程序存进 `data/runs/<runId>/program.json`。

**工序不是资产。** 工序是委员针对这一次任务临时搭出来的搭配，任务完成它就过期了；
真正沉淀下来的是**函数**（`src/capabilities/` 里一个文件一个函数，提示词也在里面），函数才复用、才跨车间、才值得维护。
`programs/` 目录里放的是示例与少数值得反复用的搭配，不是「工序库」，也不是积累对象。
每份工序都留在 `data/runs/<runId>/program.json` 里，够事后追溯。

## 模型配置

每个人用自己的一份配置，仓库里只带模板 `config.example.json`，真实的 `config.json` 已在 `.gitignore` 里，不会被提交。

配置在**起跑那一刻定格**，写进 run 的上下文：一次跑几分钟的工序不会因为中途改了 `config.json`、
或者面板切到别的车间，就把后半段换到另一个模型端点上去。下面是定格的读取顺序（后者覆盖前者）：

1. `<仓库>/config.json`（项目级，开发者自己填）
2. `<车间>/.my-workshop/config.json`（车间级，可选）
3. 环境变量 `MY_WORKSHOP_LLM_URL` / `BASE_URL` / `KEY` / `MODEL`

设了 `MY_WORKSHOP_CONFIG` 时**只认它一个文件**（测试、CI、多环境固定配置用）。
文件形状：

```json
{ "llm": { "baseUrl": "https://relay.example.com/v1", "model": "model-name", "key": "sk-..." } }
```

`url` 是完整端点，`baseUrl` 只给前缀（自动补 `/chat/completions`），`url` 优先。
仓库不预设任何提供方、地址或模型：换谁的部署就填谁自己的。

模型函数的输出包含 `text / json（给了 schema 时）/ model / usage /
promptSha256 / outputSha256 / attempts`。schema 校验失败会把错误回给模型修一次，
再失败抛 `LLM_OUTPUT_INVALID`（不可重试）。能力本身只发一次 HTTP，重试统一交给 runner。

## 超时与取消

- 每次尝试都有超时：能力接 `ctx.signal`，接不住的由 `Promise.race` 兜底。
- 整次运行可设 `--timeout` 或 `MY_WORKSHOP_RUN_TIMEOUT_MS`，超时标 `failed`、`crash: RUN_TIMEOUT:...`。
- 取消可分进程：`cancelRun` 写 `logs/cancel.json` 再按 pid 结束进程；
  跑着的进程每一步开始前也会看这个标记，能合作就合作停。

## 环境变量

| 变量 | 作用 |
|---|---|
| `MY_WORKSHOP_DATA_DIR` | 数据根目录（缺省 `./data`） |
| `MY_WORKSHOP_PROGRAMS_DIR` | 程序目录（缺省 `./programs`），车间可自带工序 |
| `MY_WORKSHOP_STEP_TIMEOUT_MS` | 单步默认超时 |
| `MY_WORKSHOP_RUN_TIMEOUT_MS` | 整次运行超时 |
| `MY_WORKSHOP_CONFIG` | 指定唯一一份模型配置文件（不再叠加项目级/车间级） |
| `MY_WORKSHOP_LLM_*` | 见上 |

## 测试

```sh
node --test
```

## 还没做

- 依赖拓扑执行（现在是顺序 + `map` 并行；任意 DAG 还没做）。
- `call` 子程序（子程序只 produce，commit 只在顶层）。
- 每条验收标准都有 verify 步认领（语义判，暂时只能靠委员自查）。

## 已做（2026-12-12）

- 编译期检查：引用只能指向更早步骤、字段必须存在、输入类型与上游输出类型要兼容（`PROGRAM_REF_UNRESOLVED` / `PROGRAM_TYPE_MISMATCH`）。
- 步骤级 `map`：`map: "$input.items"`，元素用 `$item`、下标用 `$index`，输出收集成数组，最多 4 路并发。
- 化的常用动作：`merge-text`、`slice-text`、`replace-text`。
- 判的数值判：`verify-number`（阈值、区间、期望值与误差）。
- `read-file` 的车间根约束：默认只读车间本身；要放宽设 `MY_WORKSHOP_READ_ROOTS`（分号或逗号分隔）。
- 实例：工序步骤写 `use: "实例名"` 复用一组常用参数（input 里的同名参数覆盖实例），示例见 `instances.example.json`；
  展开在核心（`src/core/instances.mjs`），文件工序、内联程序、按存档续跑都走同一套，实例文件读 `<车间>/.my-workshop/instances.json` 或 `data/instances.json`。
- 错误码附一句人话：回执的步骤里多了 `errorHint` 字段。

## 已做（2026-12-13）

- **模型配置在起跑时定格**：`loadConfig()` 的结果随 run 进 `ctx.config`，能力只用它；面板一个进程看多个车间时，环境变量被下一个请求改掉也不会把后半段换到别的端点上去。读根（`MY_WORKSHOP_READ_ROOTS`）与单步超时同样定格。
- **实例展开进核心**：以前只有 MCP 的 `run_inline` 展开 `use`，放进 `programs/` 的工序写 `use` 会被当「缺 capability」拒掉；现在文件工序、内联程序、按存档续跑都走 `src/core/instances.mjs`。
- **错误提示表补齐并支持前缀**：`hintFor()` 先查完整码再查前缀（`LLM_HTTP_401` 这类），补了模型、边界、实例、续跑、promote、数值判等常见码；MCP 与 `summary.failure` 仍然是同一份。
- **面板**：字段说明与必填取自能力合同（整值透传时才认），缺必填不发车；数组字段用「一行一条」；从「最近运行」点一条会定位并高亮那一次；每条运行可「沿用这次输入」；硬刷新会重扫目录、重装工序表并补遗留运行；工序表重装与摘要、输入的读盘都按 mtime 缓存，自动刷新不再每 300 毫秒重读一遍磁盘。
- `listRuns` 把本进程里正在跑的 run 也报出来（`live: true`），面板与 MCP 的 `status` 都能看到「现在在跑什么」。

