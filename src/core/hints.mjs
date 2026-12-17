// 错误码 → 一句能动手的话（2026-12-13 统一到一处）。
// 原来这张表在 src/mcp.mjs（给人看）和 src/core/runner.mjs（写进 summary.failure）各有一份，
// 同一码两种说法迟早会漂，改一处忘一处。现在只有这一份，两处都从这儿取。
// 约定：一句说清「先看哪里 / 接着做什么」，不解释原理，不承诺修好。
//
// 查法：先按完整码查表，查不到再按前缀查（LLM_HTTP_401 这类带状态码的走前缀）。
// 前缀命中不了就返回空串，调用方据此决定不写 hint——宁可没有，也别给一句放之四海皆准的空话。
export const ERROR_HINTS = {
  // 路径与边界
  PATH_OUTSIDE_STAGING: '写入路径必须在本次运行的 staging 里；给相对路径，或先 promote-file',
  PATH_OUTSIDE_OUTPUT: '交付落点必须在成品区或工作区里',
  PATH_OUTSIDE_WORKSHOP: '路径在工作区边界外；受限档位请用工作区或中央区域（读取全盘可用 read-file；秘密目录始终禁止）',
  SECRET_PATH_DENIED: '目标位于用户指定的秘密区域；不要尝试读取或写入，换公开资料',
  PATH_INSIDE_STAGING: '交付落点不能落在本次运行的暂存区里；换个文件名或目录',
  PROMOTE_TO_IS_DIR: '交付落点写成了目录；to 要是文件名（可以带子目录）',
  BOUNDARY_VIOLATION: '这一步的能力声明与执行条件不符；先查它的 boundary 与 writes，不要绕开它硬写',
  CAPABILITY_CONTRACT_MISSING: '能力合同缺字段；这是代码问题，不是调用参数问题',

  // 引用与工作流
  REF_UNRESOLVED: '引用的步骤或字段解析不到；看错误里的 ref，改成 $input.* 或 $steps.<id>.output.*',
  PROGRAM_REF_UNRESOLVED: '引用只能指向更早的步骤；检查步骤顺序与字段名',
  PROGRAM_TYPE_MISMATCH: '上游输出类型与下游参数不兼容；中间加一个「化」的动作',
  PROGRAM_INVALID: '工作流格式不对；每步要有 id、capability、input',
  INSTANCE_NOT_FOUND: '步骤里的 use 没有对应实例；先建 data/instances.json 或 <工作区>/.my-workshop/instances.json',
  UNKNOWN_CAPABILITY: '能力名不对；先 list 看可用的 id（函数与内置动作都能用）',
  UNKNOWN_PROGRAM: '工作流 id 不对；先 list 看有哪些，或按运行的存档再跑一次',
  UNKNOWN_RUN: 'runId 形状不对或不存在；从 status 或面板里复制完整 runId',
  MAP_INVALID: 'map 的 over 必须是数组引用',
  MAP_FAILED: 'map 里有元素失败；先看前几条错误找共同原因，别逐个改数据',

  // 模型
  LLM_NOT_CONFIGURED: '模型端点或密钥没配；看回执里列的配置文件路径',
  LLM_UNAUTHORIZED: '密钥被上游拒绝；换 key、或确认 keyEnv 与 keyFile 指的那份还有效',
  LLM_NETWORK: '连不上模型端点；先确认代理与地址能打开，再重跑',
  LLM_BAD_RESPONSE: '模型返回了空正文；换模型或关掉思考（thinking:false）再试',
  LLM_OUTPUT_INVALID: '模型输出不符合 schema；改提示词或参数',

  // 超时与取消
  STEP_TIMEOUT: '这一步超时；单步可覆盖 timeoutMs，或把它拆小',
  TIMEOUT: '这一步超时；单步可覆盖 timeoutMs，或把它拆小',
  RUN_TIMEOUT: '整次运行超时；先看卡在哪一步，把它拆小或单独跑',
  STEP_ABORTED: '这一步被取消；要接着跑就用 resume，别从第一步重来',
  // 独立 worker 的死因：进程没了不等于任务写完，要给下一步指路
  WORKER_PROCESS_GONE: '执行这一步的 worker 进程没了（崩溃 / 被外部结束 / 内存不足）；看 summary.crashDetail 定位最后一步，拆小或重跑',
  WORKER_SPEC_MISSING: 'worker 读不回程序或步骤名册；看 crash 前缀后的具体原因，通常是程序里有无法序列化的输入',
  WORKER_UNCAUGHT: 'worker 抛了未捕获的异常；这是执行器问题，把 crash 原文带回去',
  WORKER_UNHANDLED: 'worker 有未处理的 Promise 拒绝；把 crash 原文带回去',

  // 文本与数据动作
  NOT_UTF8: '字节不是合法 UTF-8；先 decode-text 或换文件',
  TEXT_INVALID: '这一步只收文本；先 decode-text 把 base64 换过来',
  MERGE_NO_PARTS: 'merge-text 至少要一段非空文本',
  SPLIT_NO_TEXT: 'split-lines 要文本；先 decode-text',
  SLICE_NO_TEXT: 'slice-text 要文本；先 decode-text',
  SLICE_HEADING_NOT_FOUND: '要切的标题没找到；先确认标题原文（大小写与空格都要对）',
  SLICE_BAD_START: '起始行号不对；行号从 1 开始，且不能超过总行数',
  SLICE_BAD_END: '结束行号要大于等于起始行号',
  STRIP_NO_TEXT: 'strip-fence 要文本；先 decode-text',
  STRIP_MARKER_NOT_FOUND: '按标记没截到段落；确认标记在原文里出现两次以上',
  REPLACE_NOT_UNIQUE: '锚点在文本里出现了多次；把 from 写长一点，或加 all:true 全替换',
  REPLACE_NO_TEXT: 'replace-text 要文本；先把正文取出来',
  REPLACE_NO_TO: 'replace-text 缺 to 参数（替换成什么，可以是空串）',
  REPLACE_EMPTY_FROM: 'replace-text 的 from 不能为空',
  TEMPLATE_MISSING: 'fill-template 缺模板；template 是必填',
  TEMPLATE_MISSING_VAR: '模板里的占位符在 vars 里没有值；按错误里的名字补上，或从模板里删掉',
  EXTRACT_NO_MATERIAL: 'extract 没有材料；先把要提炼的正文取出来传进去',
  DRAFT_NO_MATERIALS: 'draft 没有材料；先提炼或拼好材料再成稿',
  DRAW_NO_SCENE: 'draw 要场景描述；scene 是必填',
  ANIMATE_NO_SCENE: 'animate 要场景描述；scene 是必填',
  JUDGE_NO_SUBJECT: 'judge 要判的成品；subject 是必填',
  JUDGE_NO_RUBRIC: 'judge 要验收清单；rubric 是必填',
  JUDGE_BAD_RUBRIC: '验收清单格式不对；rubric 要字符串或字符串数组',

  // 校验
  VERIFY_FAILED: '校验没过；先分辨是被验的数据不对，还是期望值写错——两样都报这一条',
  VERIFY_NEEDS_TEXT: '这项检查要文本；再传一份 text，或先 decode-text',
  VERIFY_NO_EXPECTATION: '没给验收条件；expect 里至少写一项（字数、哈希、包含、结构）',
  VERIFY_NO_DATA: '没有可验的数据；先 read-file 或 decode-text',
  VERIFY_BAD_PATTERN: '正则写错了；先单独确认这个正则能匹配',
  VERIFY_BAD_SHA: '期望的 sha256 形状不对；要 64 位十六进制',
  JUDGE_REJECTED: '语义验收没过；看逐条理由改成品或改清单口径，不要靠放宽标准过',

  // 读盘与续跑
  READ_FAILED: '读不到文件；先单独跑一次 read-file 确认路径与权限',
  NOT_FOUND: '找不到对象；确认程序 id、能力名或路径',
  NOTHING_TO_RESUME: '这次运行没有可续的断点（全成功了，或还没开始）',
  RUN_ALREADY_SUCCEEDED: '这次运行已经成功了，不用续跑；要再跑就新起一次',
  RESUME_MISMATCH: '存档里的步骤和当前工作流对不上；按 run 目录里的 program.json 还原后再续',
  RESUME_OUTPUT_MISSING: '断点之前的某一步没有输出，不能继承；只能从更早的地方重跑',
  PROGRAM_ARCHIVE_UNUSABLE: '这次运行没留下可用的程序存档；只能重跑原工作流',
};

// 带变化的码按前缀兜底：LLM_HTTP_401 / 429 / 500、VERIFY_NUMBER_* 这类
const PREFIX_HINTS = {
  LLM_HTTP_: '模型端点返回错误状态；401 是密钥，403 多半是额度或权限，429 是限流，5xx 是上游自己的问题',
  VERIFY_NUMBER_: '数值判没过；看期望区间与实测值差多少',
  VERIFY_: '校验没过；按错误里的字段名先看被验的数据',
  EXTRACT_: '提炼这一步的参数或材料不对；看错误里缺什么',
  DRAFT_: '成稿这一步的参数不对；看 audience、skeleton、maxChars',
  JUDGE_: '验收这一步的参数不对；看 subject 与 rubric',
  SLICE_: '切段参数不对；看标题或行号是否在范围内',
  STRIP_: '剥壳参数不对；看标记与原文',
};

/** 按完整码或前缀取一句提示；没有就返回空串。 */
export function hintFor(code) {
  const key = String(code ?? '').trim();
  if (key === '') return '';
  if (ERROR_HINTS[key]) return ERROR_HINTS[key];
  for (const [prefix, hint] of Object.entries(PREFIX_HINTS)) {
    if (key.startsWith(prefix)) return hint;
  }
  return '';
}
