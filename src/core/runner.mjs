// 执行器：负责 runId 分配、目录搭建、步骤顺序执行、事件日志、重试、取消与摘要落盘。
// 状态机：pending → running → succeeded | failed | cancelled；进程意外消失的遗留 run
// 由 recoverRuns() 补成 abandoned / cancelled（按 logs/cancel.json 判断）。
//
// 独立性前提：run 可以在独立进程里执行，所以
//   1. 目录里必须有 run.json（pid、程序哈希、步骤名册），否则重启后什么都不认识；
//   2. 取消必须跨进程可用：写 logs/cancel.json，再按 pid 结束进程；
//   3. 每一步都必须有超时，能力自己接 signal，接不住的用 race 兜底。
import { getEnv } from './env.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getExecutable, getProgram, normalizeProgram, isStandardCapability } from './registry.mjs';
import { loadConfig } from './config.mjs';
import { loadInstances } from './instances.mjs';
import { evaluatePolicy, isRetryableCapability } from './policy.mjs';
import { createPolicyApprovalProvider } from './approval.mjs';
import { dispatchProvider } from '../providers/invoke.mjs';
import { currentWorkspaceRoot } from './workspace.mjs';
import { validate } from './validate.mjs';
import { isInside } from './paths.mjs';
import { renameWithRetry } from './file-lock.mjs';
import { hintFor } from './hints.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..', '..');
// 独立 worker 的入口：每 run 一个 detached 进程，工作流不再绑在 MCP/面板/内核进程上
const WORKER_ENTRY = path.join(HERE, 'worker.mjs');

// 单步默认超时；能力合同里的 timeoutMs 优先
const DEFAULT_STEP_TIMEOUT_MS = 300_000;
// 单步输出超过这个字节数就挪到 logs/steps/，summary 里只留指针
const OUTPUT_INLINE_LIMIT = 2048;
// 每个步骤最多尝试几次（1 次正式 + 1 次重试）
const MAX_ATTEMPTS = 2;
const RUN_ID_RE = /^run-\d{8}-\d+$/;

// 本进程里出现过的所有 run：`<dataRoot>::<runId>` -> 记录。
// 不同工作区是不同数据根，各自可能从 001 开始编号；只按 runId 当键会串读、串取消。
const runs = new Map();
const runKeyOf = (runId) => `${dataRoot()}::${runId}`;
// 已经分配出去的最大序号，保证进程内单调递增
const lastSeqByRoot = new Map();
// 分配 runId 的串行锁，避免并发起跑时撞号
let allocChain = Promise.resolve();
// 遗留 run 的补摘要只做一次
const recoverPromises = new Map();

function nowIso() {
  return new Date().toISOString();
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// 程序里可能有 getter / Proxy 这种不可序列化的输入；算哈希不能把整个 run 拖死
function safeProgramHash(steps) {
  try {
    return sha256(JSON.stringify(steps));
  } catch {
    return 'UNHASHABLE';
  }
}

function errorCodeOf(message) {
  const matched = /^([A-Z][A-Z0-9_]{2,}):/.exec(String(message ?? ''));
  return matched ? matched[1] : 'UNKNOWN';
}

// 失败回执要能直接决定下一步（2026-12-13 借鉴先进 agent 的「错误要说清错在哪、下一步怎么走」）：
// 把失败那一步的输入留下来，录一条 hint，再拼一条能直接粘的续跑命令。
// 输入只留摘要：长文本报字数、数组只留前三项、嵌套只两层——回执不是备份。
const RECORD_TEXT = 160;
function clipForRecord(value, depth = 0, mark = null) {
  if (typeof value === 'string') {
    if (value.length > RECORD_TEXT) {
      if (mark) mark.clipped = true;
      return `<${value.length} 字>`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (depth >= 2) {
      if (mark) mark.clipped = true;
      return `<${value.length} 项>`;
    }
    return value.slice(0, 3).map((item) => clipForRecord(item, depth + 1, mark));
  }
  if (value && typeof value === 'object') {
    if (depth >= 2) {
      if (mark) mark.clipped = true;
      return `<对象 ${Object.keys(value).length} 个字段>`;
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = clipForRecord(item, depth + 1, mark);
    return out;
  }
  return value;
}

/** 从失败的步骤生成一段可直接执行的诊断：哪步、什么错、可疑输入、怎么续跑。 */
function diagnosisOf(record) {
  const failed = record.steps.find((step) => step.status === 'failed' || step.status === 'cancelled');
  if (!failed) return null;
  const code = errorCodeOf(failed.error);
  const patch = { [failed.id]: failed.input ?? {} };
  const clipped = failed.inputClipped === true;
  return {
    step: failed.id,
    capability: failed.capability,
    status: failed.status,
    code,
    message: String(failed.error ?? ''),
    ...(failed.attempts !== undefined ? { attempts: failed.attempts } : {}),
    ...(failed.input !== undefined ? { input: failed.input } : {}),
    ...(hintFor(code) ? { hint: hintFor(code) } : {}),
    // 输入里有长文本被摘要时，这条命令不能直接粘：把 <N 字> 当真的参数发出去，会拿占位符当真值跑。
    ...(clipped
      ? {
          resume: `node src/main.mjs resume ${record.runId} --patch '<把这一步的 input 换成真值>'`,
          resumeNote: '这一步的输入里有长文本，已摘要成 <N 字>；续跑前把 patch 换成真值。',
        }
      : { resume: `node src/main.mjs resume ${record.runId} --patch '${JSON.stringify(patch)}'` }),
  };
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function existsFile(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function readJsonFile(target) {
  try {
    return JSON.parse(await fs.readFile(target, 'utf8'));
  } catch {
    return null;
  }
}

// data 根目录可被环境变量顶掉（测试用来指向临时目录）
function dataRoot() {
  const override = getEnv('DATA_DIR');
  return override ? path.resolve(override) : path.join(PROJECT_ROOT, 'data');
}

function runsRoot() {
  return path.join(dataRoot(), 'runs');
}

function runDirOf(runId) {
  return path.join(runsRoot(), runId);
}

function assertRunId(runId) {
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) {
    throw new Error(`UNKNOWN_RUN:${runId}`);
  }
}

function stamp(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function withAllocLock(fn) {
  const started = allocChain.then(fn, fn);
  allocChain = started.then(
    () => {},
    () => {},
  );
  return started;
}

// 扫已有 run 目录取最大序号：序号全局递增（跨天也不回退），因此同一天必然不重复
async function scanMaxSeq() {
  let names = [];
  try {
    names = await fs.readdir(runsRoot());
  } catch (err) {
    if (err.code === 'ENOENT') return 0;
    throw err;
  }
  let max = 0;
  for (const name of names) {
    const matched = /^run-\d{8}-(\d+)$/.exec(name);
    if (matched) max = Math.max(max, Number(matched[1]));
  }
  return max;
}

/**
 * 独占创建 run 目录并定下 runId。
 * 用 mkdir(recursive:false) 的 EEXIST 兜底：即使两个进程同时算到同一个号，也只有一个能建成。
 */
async function allocateRun() {
  await fs.mkdir(runsRoot(), { recursive: true });
  for (;;) {
    const root = dataRoot();
    const seq = Math.max(lastSeqByRoot.get(root) ?? 0, await scanMaxSeq()) + 1;
    lastSeqByRoot.set(root, seq);
    const runId = `run-${stamp()}-${String(seq).padStart(3, '0')}`;
    const dir = path.join(runsRoot(), runId);
    try {
      await fs.mkdir(dir, { recursive: false });
      return { runId, dir };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // 撞号了，下一轮序号继续 +1
    }
  }
}

// 事件日志：一行一个事件，seq 从 1 连续递增
class EventLog {
  #file;
  #seq = 0;
  #chain = Promise.resolve();

  constructor(file) {
    this.#file = file;
  }

  // map 会并发 emit：写成串行链，落盘顺序始终与 seq 一致，读事件的人不用自己排
  async emit(event) {
    const write = this.#chain.then(async () => {
      this.#seq += 1;
      const line = JSON.stringify({ seq: this.#seq, at: nowIso(), ...event });
      await fs.appendFile(this.#file, `${line}\n`, 'utf8');
    });
    this.#chain = write.catch(() => {});
    return write;
  }
}

// 取 a.b.c
// 路径取值：a.b.c 的点路径 + items[0] 的数组下标。
// 为什么要下标：list-dir / split-lines 的输出是列表，工作流要「取第一条」就得能写 items[0]。path；
// 以前没有这个语法，Agent只能多跑一步数组加工，或者干脆取不到。
function pick(source, dotted) {
  let cursor = source;
  for (const segment of dotted.split('.')) {
    if (cursor === null || cursor === undefined) return undefined;
    // 一段里可能有多个下标：items[0][1]
    const match = /^([^\[\]]*)((?:\[\d+\])*)$/.exec(segment);
    if (!match) return undefined;
    const [, key, brackets] = match;
    if (key !== '') {
      if (typeof cursor !== 'object') return undefined;
      cursor = cursor[key];
    }
    if (brackets !== '') {
      for (const indexText of brackets.match(/\[(\d+)\]/g) ?? []) {
        const index = Number(indexText.slice(1, -1));
        if (!Array.isArray(cursor)) return undefined;
        if (index >= cursor.length) return undefined;
        cursor = cursor[index];
      }
    }
  }
  return cursor;
}

// 解析步骤输入里的引用：$input.x.y / $steps.<stepId>.output.z
// 注意：$steps.X 只解析到该步的 output，拿不到 status / capability / error 这些运行元数据。
//
// 打不中的处理分两种：
//   $input.* 打不中 ＝ 这个可选参数没给，当没写（继续跑）；
//   $steps.* 打不中 ＝ 引用写错了（步骤名拼错、字段名写错、拿了运行元数据），必须报错。
// 以前一律静默丢掉，结果是 write-file 少一个必填字段、能力报一个不相干的错，
// 或者把一个字面量当数据写进成品（run-20261209-005 的 16 字节、013 的 6 字节）。
/** 限并发地跑一组任务，结果按原顺序放回。map 步骤用它，避免一次开上百个模型调用。 */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

function resolveValue(value, scope, misses) {
  if (typeof value === 'string') {
    if (value === '$item') return scope.item;
    if (value.startsWith('$item.')) return pick(scope.item, value.slice('$item.'.length));
    if (value === '$index') return scope.index;
    if (value.startsWith('$input.')) return pick(scope.input, value.slice('$input.'.length));
    if (value.startsWith('$steps.')) {
      const rest = value.slice('$steps.'.length);
      const dot = rest.indexOf('.');
      const stepId = dot === -1 ? rest : rest.slice(0, dot);
      const tail = dot === -1 ? '' : rest.slice(dot + 1);
      const step = scope.steps[stepId];
      if (!step) {
        misses.push({ ref: value, reason: `前面没有步骤 ${stepId}` });
        return undefined;
      }
      const output = step.output;
      if (tail === '' || tail === 'output') return output;
      if (tail.startsWith('output.')) {
        const field = tail.slice('output.'.length);
        const resolved = pick(output, field);
        if (resolved === undefined) {
          const fields = output && typeof output === 'object' ? Object.keys(output) : [];
          misses.push({
            ref: value,
            reason: fields.length > 0
              ? `步骤 ${stepId} 的输出没有 ${field}；可用字段：${fields.join('、')}`
              : `步骤 ${stepId} 的输出不是对象，取不到 ${field}`,
          });
        }
        return resolved;
      }
      // 白名单：只放行 output，其余运行元数据一律不给
      misses.push({ ref: value, reason: `只放行 output；status / error / capability 这些运行元数据不能引用` });
      return undefined;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => resolveValue(item, scope, misses));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const before = misses.length;
      const resolved = resolveValue(item, scope, misses);
      // $steps.* 打不中已经记进 misses，步骤会在调用能力之前失败，这里不再往下塞
      if (misses.length > before) continue;
      // 引用打不中（比如输入里没给这个字段）就当没写，别把 undefined 塞进输入去撞 schema
      if (resolved === undefined) continue;
      out[key] = resolved;
    }
    return out;
  }
  return value;
}

/**
 * 调一次能力：给这一步一个带超时的 signal，并用 race 兜底——
 * 能力不接 signal 也不能把整个运行拖死。
 */
function invokeWithTimeout(capability, input, ctxBase, runSignal, timeoutMs) {
  const stepController = new AbortController();
  let timerId;
  if (timeoutMs > 0) {
    timerId = setTimeout(() => stepController.abort(), timeoutMs);
  }
  const signal = AbortSignal.any([runSignal, stepController.signal]);
  const ctx = { ...ctxBase, signal };

  // 统一 Provider 分派：native / llm / mcp 在这里被一层隔开，Workflow Runtime 不关心具体实现。
  const promise = Promise.resolve().then(() => dispatchProvider(capability, input, ctx));
  // 输掉 race 的那一边可能后失败，这里先接住，别变成 unhandled rejection
  promise.catch(() => {});

  const guard = new Promise((_, reject) => {
    const onAbort = () => {
      if (runSignal.aborted) {
        const err = new Error('STEP_ABORTED');
        err.retryable = false;
        reject(err);
        return;
      }
      const err = new Error(`STEP_TIMEOUT:${capability.id}:${timeoutMs}ms`);
      err.retryable = true;
      reject(err);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });

  return Promise.race([promise, guard]).finally(() => clearTimeout(timerId));
}

// 单次尝试：能力查不到、边界不符、输入输出不合 schema 都算一次失败，交给外层判断要不要重试
/** 一次尝试 + 按合同决定要不要补一次（map 与普通步骤共用同一套重试规则）。 */
async function attemptWithRetry(stepDef, stepInput, ctx, runSignal, timeoutMs, onRetry) {
  let attempt = 0;
  let outcome = null;
  while (attempt < MAX_ATTEMPTS) {
    attempt += 1;
    runSignal?.throwIfAborted?.();
    outcome = await attemptStep(stepDef, stepInput, ctx, runSignal, timeoutMs);
    const repeatable = outcome.capability ? isRetryableCapability(outcome.capability) : false;
    if (!outcome.ok && outcome.error?.retryable === true && repeatable && attempt < MAX_ATTEMPTS) {
      // 重试也要让人看见：原始失败、第几次重试、错误码分开报，别只在最后说「失败了」
      await onRetry?.({ attempt, nextAttempt: attempt + 1, error: outcome.error });
      continue;
    }
    break;
  }
  return { ...outcome, attempts: attempt };
}

async function attemptStep(stepDef, stepInput, ctx, runSignal, timeoutMs) {
  let capability = null;
  try {
    capability = getExecutable(stepDef.capability);
    // 统一策略评估（与直接调用同一套）：Exposure → 合同自洽 → Approval → 写边界上下文
    await evaluatePolicy({ capability, input: stepInput, ctx, mode: 'workflow' });
    // 输入校验在调用之前，输出校验在调用之后，都不放进能力里
    validate(stepInput, capability.inputSchema);
    const output = await invokeWithTimeout(capability, stepInput, ctx, runSignal, timeoutMs);
    validate(output, capability.outputSchema);
    return { ok: true, output };
  } catch (error) {
    return { ok: false, error, capability };
  }
}

// 步骤 id 不能决定物理路径：只留安全字符，其它一律换成下划线；序号在前保证唯一。
function safeSegment(id) {
  const text = String(id ?? '').replace(/[^A-Za-z0-9._\u4e00-\u9fa5-]/g, '_').replace(/\.{2,}/g, '_').slice(0, 48);
  return text === '' || text === '.' ? 'step' : text;
}

function stepOutputRel(index, stepId) {
  return `logs/steps/${String(index + 1).padStart(3, '0')}-${safeSegment(stepId)}.output.json`;
}

/** 临时文件 + rename：进程在写一半时崩掉，也不会留下半截 JSON 被当成真数据。 */
async function writeFileAtomic(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // 临时名必须足够唯一：同一毫秒里两次写同一个文件（面板并发、map 元素同时落盘）时，
  // 只有 pid + 毫秒会撞名，两条写会抢同一个临时文件，最后一次 rename 留下别人的内容。
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, text, 'utf8');
    await renameWithRetry(tmp, file);
  } catch (error) {
    // 失败就把自己这份临时文件收拾掉：不留认不出来的 .tmp（也别碰别人的：名字里带自己的随机串）
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** 步骤成功就立刻把输出落盘：进程中途崩掉时，续跑还有这一步的实际输出可用。 */
async function persistStepOutput(record, index, step) {
  if (step.output === undefined) return;
  const rel = stepOutputRel(index, step.id);
  const abs = path.join(record.dir, rel);
  const text = JSON.stringify({ output: step.output }, null, 2);
  await writeFileAtomic(abs, text);
  step.outputRef = rel;
  step.outputSha256 = sha256(JSON.stringify(step.output));
}

async function inlineOrElide(record, index, step) {
  if (step.output === undefined) return undefined;
  const text = JSON.stringify(step.output);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= OUTPUT_INLINE_LIMIT) return step.output;

  const rel = step.outputRef ?? stepOutputRel(index, step.id);
  const abs = path.join(record.dir, rel);
  if (!isInside(abs, record.dir)) throw new Error(`OUTPUT_PATH_ESCAPE:${rel}`);
  if (step.outputRef === undefined) await writeFileAtomic(abs, JSON.stringify({ output: step.output }, null, 2));
  return { elided: true, bytes, sha256: sha256(text), ref: rel.split(path.sep).join('/') };
}

async function buildSummary(record) {
  const steps = [];
  for (let index = 0; index < record.steps.length; index += 1) {
    const step = record.steps[index];
    const item = { id: step.id, capability: step.capability, status: step.status };
    if (step.inherited === true) item.inherited = true;
    if (step.mapped === true) { item.mapped = true; item.count = step.count; }
    if (step.progress) item.progress = step.progress;
    if (step.usage) item.usage = step.usage;
    if (step.elementErrors) item.elementErrors = step.elementErrors;
    if (step.attempts !== undefined) item.attempts = step.attempts;
    if (step.durationMs !== undefined) item.durationMs = step.durationMs;
    if (step.error !== undefined) {
      item.error = step.error;
      item.errorCode = errorCodeOf(step.error);
    }
    if (step.output !== undefined) item.output = await inlineOrElide(record, index, step);
    steps.push(item);
  }

  const summary = {
    runId: record.runId,
    programId: record.programId,
    ...(record.model ? { model: record.model } : {}),
    programHash: record.programHash,
    workshopRoot: record.workshopRoot,
    status: record.status,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    steps,
  };
  if (record.resumedFrom) summary.resumedFrom = record.resumedFrom;
  // 取消的两种来源（本进程 abort / 别的进程写标记）在 summary 里都写 reason，
  // 与 recoverRuns 现拼的摘要保持同一个读法。
  if (record.reason) summary.reason = record.reason;
  // 失败/取消的运行可以续跑：让调用方一眼看到下一步能做什么，不用去读文档
  if (record.status === 'failed' || record.status === 'cancelled') summary.resumable = true;

  // 用量只统计真的报了 usage 的步（目前就是走网络的 llm-step）。
  // 不叫 cost：别的步不报 token，不代表它们不花时间/算力。
  const usage = record.steps.reduce(
    (total, step) => {
      const reported = step.usage;
      if (!reported) return total;
      total.prompt_tokens += reported.prompt_tokens ?? 0;
      total.completion_tokens += reported.completion_tokens ?? 0;
      total.total_tokens += reported.total_tokens ?? 0;
      return total;
    },
    { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  );
  if (usage.total_tokens > 0) summary.usage = usage;

  // 真的用了哪些模型：每一步（含 map 元素）自己报了 model 才算。
  // 为什么要有：summary.model 只是「配置里的默认模型」，一旦工作流用了 role 或显式 model，
  // 实际跑的可能完全不是它——只给默认值等于静默换模型。这里把实际用到的列出来，
  // 与配置默认值放在一起，调用方一眼能对账。
  const usedModels = new Set();
  for (const step of record.steps) {
    const reported = step.output?.model;
    if (typeof reported === 'string' && reported !== '') usedModels.add(reported);
  }
  if (usedModels.size > 0) {
    summary.models = [...usedModels];
    if (record.model && !usedModels.has(record.model)) summary.modelIsDefaultOnly = true;
  }

  // 执行器自己崩了也要把原因带上，别只写进内存
  if (record.crash !== undefined) summary.crash = record.crash;
  // 失败/取消时给一段可直接执行的回执：哪一步、什么错、可疑输入、一行续跑命令。
  const failure = diagnosisOf(record);
  if (failure) summary.failure = failure;
  return summary;
}

async function cancelFlagFile(runDir) {
  return path.join(runDir, 'logs', 'cancel.json');
}

async function cancelRequested(runDir) {
  return existsFile(await cancelFlagFile(runDir));
}

async function writeCancelFlag(runDir) {
  await fs.mkdir(path.join(runDir, 'logs'), { recursive: true });
  await fs.writeFile(
    await cancelFlagFile(runDir),
    JSON.stringify({ requestedAt: nowIso(), by: 'cancelRun', pid: process.pid }, null, 2),
    'utf8',
  );
}

async function execute(record, program, input, options) {
  const { events, controller } = record;
  const signal = controller.signal;
  const scope = { input, steps: {} };
  const ctx = {
    runId: record.runId,
    runDir: record.dir,
    inputDir: record.inputDir,
    stagingDir: record.stagingDir,
    outputDir: record.outputDir,
    logsDir: record.logsDir,
    dataDir: dataRoot(),
    // 工作区根：exec 边界的写入范围就是它；没有 --workshop 时为空，exec 类能力会直接拒绝
    workshopDir: record.workshopRoot,
    workspaceId: record.workshopRoot ?? null,
    // Workflow 调用模式：允许 direct + workflow 级能力，拒绝 internal（除非可信内部上下文）
    invokeMode: 'workflow',
    // 可信审批来源由运行时注入（不是 Workflow JSON / 模型参数）：
    // 默认本地策略放行本地文件边界内的能力，外部写操作必须另有真实审批来源
    approvalProvider: options?.approvalProvider ?? createPolicyApprovalProvider(),
    // 起跑时定格的模型配置与读根：能力只用 ctx 里的，不再回头读环境变量
    config: record.config,
    readRoots: record.readRoots,
  };

  record.status = 'running';
  const stepTimeoutOverride = options?.stepTimeoutMs;

  // 续跑：前面已经成功的步骤直接继承输出，不重跑。
  // 继承的步骤仍然进 scope.steps，后面步的 $steps.X 引用才解析得到。
  const inherited = Array.isArray(options?.inherited) ? options.inherited : [];
  for (let index = 0; index < inherited.length; index += 1) {
    const item = inherited[index];
    const stepRecord = record.steps[index];
    stepRecord.status = 'succeeded';
    stepRecord.output = item.output;
    stepRecord.inherited = true;
    scope.steps[item.id] = { id: item.id, status: 'succeeded', output: item.output };
  }
  if (inherited.length > 0) {
    await events.emit({
      status: 'inherited',
      inherited: inherited.length,
      from: record.resumedFrom ?? null,
      stepIds: inherited.map((item) => item.id),
    });
  }

  try {
    for (let index = inherited.length; index < program.steps.length; index += 1) {
      const stepDef = program.steps[index];
      const stepRecord = record.steps[index];
      const base = { stepId: stepDef.id, capability: stepDef.capability };

      // 跨进程取消：每一步开始前看一次取消标记，别人写下的也能看见
      if (!signal.aborted && (await cancelRequested(record.dir))) {
        controller.abort();
        record.reason = 'cancel-requested';
      }

      // 已取消：这一步和后面所有步骤都跳过，不再执行业务逻辑
      if (signal.aborted) {
        stepRecord.status = 'cancelled';
        await events.emit({ ...base, status: 'cancelled' });
        continue;
      }

      const capability = (() => {
        try {
          return getExecutable(stepDef.capability);
        } catch {
          return null;
        }
      })();
      const stepTimeoutMs =
        stepTimeoutOverride ??
        capability?.timeoutMs ??
        (record.stepTimeoutDefault > 0 ? record.stepTimeoutDefault : DEFAULT_STEP_TIMEOUT_MS);

      // 步骤级 map：对数组每个元素执行同一能力，结果收集成数组。
      // step.map 只接受引用；元素用 $item、下标用 $index 引用。
      const mapRef = typeof stepDef.map === 'string'
        ? stepDef.map
        : (stepDef.map && typeof stepDef.map.over === 'string' ? stepDef.map.over : null);
      if (mapRef) {
        const mapMisses = [];
        const items = resolveValue(mapRef, scope, mapMisses);
        const startedMs = Date.now();
        if (mapMisses.length > 0 || !Array.isArray(items)) {
          const detail = mapMisses.length > 0
            ? mapMisses.map((miss) => `${miss.ref}（${miss.reason}）`).join('；')
            : `${mapRef} 不是数组`;
          stepRecord.status = 'failed';
          stepRecord.error = `MAP_INVALID:${detail}`;
          record.status = 'failed';
          await events.emit({ ...base, status: 'failed', error: stepRecord.error, errorCode: 'MAP_INVALID' });
          for (let rest = index + 1; rest < program.steps.length; rest += 1) {
            record.steps[rest].status = 'skipped';
            await events.emit({ stepId: program.steps[rest].id, capability: program.steps[rest].capability, status: 'skipped' });
          }
          break;
        }

        // 并发度：步骤级 concurrency 优先，其次运行配置，最后默认 4；上限 32，避免一次打爆上游
        const requested = Number(stepDef.concurrency ?? record.config?.mapConcurrency);
        const concurrency = Number.isFinite(requested) && requested >= 1 ? Math.min(32, Math.floor(requested)) : 4;
        stepRecord.status = 'running';
        stepRecord.startedAt = nowIso();
        stepRecord.progress = { total: items.length, started: 0, running: 0, done: 0, succeeded: 0, failed: 0, startedAt: stepRecord.startedAt };
        await events.emit({ ...base, status: 'running', mapped: true, count: items.length, progress: stepRecord.progress });
        const results = await mapLimit(items, concurrency, async (element, itemIndex) => {
          // 取消后不再启动新的元素任务
          if (signal?.aborted) return { ok: false, cancelled: true, error: new Error('STEP_ABORTED') };
          const misses = [];
          const stepInput = resolveValue(stepDef.input ?? {}, { ...scope, item: element, index: itemIndex }, misses);
          if (misses.length > 0) {
            return { ok: false, error: new Error(`REF_UNRESOLVED:${misses.map((miss) => `${miss.ref}（${miss.reason}）`).join('；')}`) };
          }
          // 逐元素进度：开始/完成都记账，面板与 inspect 才看得出「跑到第几个了」
          const elementStartedMs = Date.now();
          stepRecord.progress.started += 1;
          stepRecord.progress.running += 1;
          await events.emit({ ...base, status: 'element_started', mapped: true, index: itemIndex, started: stepRecord.progress.started, done: stepRecord.progress.done, total: items.length });
          const outcome = await attemptWithRetry(stepDef, stepInput, ctx, signal, stepTimeoutMs, async ({ attempt, nextAttempt, error }) => {
            const message = String(error?.message ?? error ?? '');
            await events.emit({
              ...base, status: 'element_retry', mapped: true, index: itemIndex,
              attempt, nextAttempt, error: message, errorCode: errorCodeOf(message),
              done: stepRecord.progress.done, total: items.length,
            });
          });
          stepRecord.progress.running = Math.max(0, stepRecord.progress.running - 1);
          stepRecord.progress.done += 1;
          if (outcome.ok) {
            stepRecord.progress.succeeded += 1;
            await events.emit({ ...base, status: 'element_succeeded', mapped: true, index: itemIndex, durationMs: Date.now() - elementStartedMs, attempts: outcome.attempts ?? 1, done: stepRecord.progress.done, succeeded: stepRecord.progress.succeeded, total: items.length });
          } else {
            stepRecord.progress.failed += 1;
            const message = String(outcome.error?.message ?? outcome.error ?? '');
            await events.emit({ ...base, status: 'element_failed', mapped: true, index: itemIndex, durationMs: Date.now() - elementStartedMs, error: message, errorCode: errorCodeOf(message), done: stepRecord.progress.done, failed: stepRecord.progress.failed, total: items.length });
          }
          return outcome;
        });

        stepRecord.mapped = true;
        stepRecord.count = items.length;
        stepRecord.durationMs = Date.now() - startedMs;
        stepRecord.attempts = Math.max(1, ...results.map((item) => item?.attempts ?? 1));
        // 每个元素的用量都要算进来（以前 map 里的模型调用一条都不计）
        const mapUsage = results.reduce((total, item) => {
          const reported = item?.ok ? item.output?.usage : null;
          if (!reported || typeof reported !== 'object') return total;
          total.prompt_tokens += reported.prompt_tokens ?? 0;
          total.completion_tokens += reported.completion_tokens ?? 0;
          total.total_tokens += reported.total_tokens ?? 0;
          return total;
        }, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
        if (mapUsage.total_tokens > 0) stepRecord.usage = mapUsage;

        // 取消：不是失败，也不能记成 MAP_FAILED
        if (signal?.aborted && !record.timedOut) {
          stepRecord.status = 'cancelled';
          await events.emit({ ...base, status: 'cancelled', mapped: true, count: items.length });
          for (let rest = index + 1; rest < program.steps.length; rest += 1) {
            record.steps[rest].status = 'cancelled';
            await events.emit({ stepId: program.steps[rest].id, capability: program.steps[rest].capability, status: 'cancelled' });
          }
          break;
        }

        const failures = results.map((item, itemIndex) => ({
          index: itemIndex,
          code: item?.ok === false ? errorCodeOf(String(item.error?.message ?? item.error ?? '')) : '',
          error: item?.ok === false ? String(item.error?.message ?? item.error ?? '') : '',
        })).filter((item) => item.error !== '');
        if (failures.length > 0) {
          stepRecord.status = 'failed';
          stepRecord.error = `MAP_FAILED:${failures.length}/${items.length} 个元素失败；${failures.slice(0, 3).map((item) => `#${item.index} ${item.error}`).join('；')}`;
          stepRecord.elementErrors = failures.slice(0, 20);
          record.status = 'failed';
          await events.emit({ ...base, status: 'failed', error: stepRecord.error, errorCode: 'MAP_FAILED', mapped: true, count: items.length });
          for (let rest = index + 1; rest < program.steps.length; rest += 1) {
            record.steps[rest].status = 'skipped';
            await events.emit({ stepId: program.steps[rest].id, capability: program.steps[rest].capability, status: 'skipped' });
          }
          break;
        }
        const outputs = results.map((item) => item.output);
        stepRecord.status = 'succeeded';
        stepRecord.output = outputs;
        await persistStepOutput(record, index, stepRecord);
        scope.steps[stepDef.id] = { id: stepDef.id, status: 'succeeded', output: outputs };
        await events.emit({ ...base, status: 'succeeded', durationMs: stepRecord.durationMs, mapped: true, count: items.length, ...(stepRecord.outputRef ? { outputRef: stepRecord.outputRef } : {}) });
        continue;
      }

      // 引用解析放在调用能力之前：打不中就直接失败在这一步，别把错交给下游能力去猜。
      const misses = [];
      const stepInput = resolveValue(stepDef.input ?? {}, scope, misses);
      // 留一份摘要进步骤记录：失败时回执要能告诉你「哪一步、哪个参数可疑、怎么续跑」。
      // 记的是步骤定义里的 input（带 $steps 引用），不是解析后的值——续跑时你改的就是这份；
      // 解析后的值里往往塞着上一步的整篇文本，记下来既大又没法直接拿来 patch。
      const clipMark = { clipped: false };
      stepRecord.input = clipForRecord(stepDef.input ?? {}, 0, clipMark);
      if (clipMark.clipped) stepRecord.inputClipped = true;
      const startedMs = Date.now();
      let outcome = null;
      let attempt = 0;

      if (misses.length > 0) {
        const detail = misses.map((miss) => `${miss.ref}（${miss.reason}）`).join('；');
        const err = new Error(`REF_UNRESOLVED:${detail}`);
        err.retryable = false;
        outcome = { ok: false, error: err, capability };
        attempt = 1;
      } else {
        while (attempt < MAX_ATTEMPTS) {
          attempt += 1;
          stepRecord.status = 'running';
          await events.emit({ ...base, attempt, status: 'running' });

          outcome = await attemptStep(stepDef, stepInput, ctx, signal, stepTimeoutMs);

          // 只有「错误自称可重试」且「这一步重复执行安全」才补一次尝试。
          // commit 是唯一不可重复的边界：重复就是覆盖成品。
          const repeatable = outcome.capability ? isRetryableCapability(outcome.capability) : false;
          if (!outcome.ok && outcome.error?.retryable === true && repeatable && attempt < MAX_ATTEMPTS) {
            await events.emit({ ...base, attempt, status: 'retrying', error: String(outcome.error?.message ?? outcome.error) });
            continue;
          }
          break;
        }
      }

      stepRecord.attempts = attempt;
      stepRecord.durationMs = Date.now() - startedMs;

      if (!outcome.ok) {
        const message = String(outcome.error?.message ?? outcome.error);

        // 取消打断了这一步：算 cancelled，不算 failed；后面的步骤也一并 cancelled
        if (!record.timedOut && signal.aborted) {
          stepRecord.status = 'cancelled';
          await events.emit({ ...base, attempt, durationMs: stepRecord.durationMs, status: 'cancelled' });
          for (let rest = index + 1; rest < program.steps.length; rest += 1) {
            record.steps[rest].status = 'cancelled';
            await events.emit({
              stepId: program.steps[rest].id,
              capability: program.steps[rest].capability,
              status: 'cancelled',
            });
          }
          break;
        }

        stepRecord.status = 'failed';
        stepRecord.error = message;
        stepRecord.output = undefined;
        await events.emit({
          ...base,
          attempt,
          durationMs: stepRecord.durationMs,
          status: 'failed',
          error: message,
          errorCode: errorCodeOf(message),
        });
        record.status = 'failed';

        // 任一步失败：后面全部不再执行，状态记 skipped（cancelled 只留给真取消）
        for (let rest = index + 1; rest < program.steps.length; rest += 1) {
          const skipped = record.steps[rest];
          skipped.status = 'skipped';
          await events.emit({
            stepId: program.steps[rest].id,
            capability: program.steps[rest].capability,
            status: 'skipped',
          });
        }
        break;
      }

      stepRecord.status = 'succeeded';
      stepRecord.output = outcome.output;
      // 能力自报的用量（llm-step 的 usage）留在步骤记录上，供 summary 汇总；
      // 大输出会被挪盘，但用量必须留在 summary 里，所以不能只从 output 里取。
      if (outcome.output && typeof outcome.output.usage === 'object' && outcome.output.usage !== null) {
        stepRecord.usage = outcome.output.usage;
      }
      await persistStepOutput(record, index, stepRecord);
      scope.steps[stepDef.id] = { id: stepDef.id, status: 'succeeded', output: stepRecord.output };
      await events.emit({
        ...base,
        attempt,
        durationMs: stepRecord.durationMs,
        status: 'succeeded',
        ...(stepRecord.outputRef ? { outputRef: stepRecord.outputRef } : {}),
      });
    }

    // 超时中止：后面的步骤算 cancelled，整体标 failed 并带上原因
    if (signal.aborted) {
      for (const step of record.steps) {
        if (step.status === 'pending' || step.status === 'running') step.status = 'cancelled';
      }
    }

    if (record.status === 'running') {
      if (record.timedOut) {
        record.status = 'failed';
        record.crash = `RUN_TIMEOUT:${record.runTimeoutMs}ms`;
      } else {
        record.status = signal.aborted ? 'cancelled' : 'succeeded';
        // 取消要能事后分得清是「谁提的」：本进程 abort 还是别的进程写了取消标记。
        // 跨进程合成的摘要也用 reason=cancel-requested，两边的读法一致。
        if (record.status === 'cancelled') record.reason = 'cancel-requested';
      }
    }
  } catch (error) {
    // 兜底：执行器自身出问题，也要落到 failed 并留摘要
    record.status = 'failed';
    record.crash = String(error?.message ?? error);
    for (const step of record.steps) {
      if (step.status === 'pending' || step.status === 'running') step.status = 'skipped';
    }
  }

  record.endedAt = nowIso();
  const summary = await buildSummary(record);
  record.summary = summary;
  await writeFileAtomic(path.join(record.logsDir, 'summary.json'), JSON.stringify(summary, null, 2));
  return summary;
}

/**
 * 提交时的静态校验：每个 $steps.<id>.output.<字段> 必须指向「前面存在且真有的字段」。
 * 以前只在跑到那一步才知道引用写错（REF_UNRESOLVED），前面已经烧掉的模型调用全白费；
 * 批量工作流动辄 20–30 步，写错一个字段位置就能浪费十几次调用。
 * 只查能静态确定的：步骤 id 与 outputSchema 的顶层字段；$input.* 不查（运行时才知道）。
 */
/**
 * 编译期检查（不执行任何能力、不建 run）：格式、能力存在性、map 限制、引用与类型。
 * CLI / MCP / 面板都用这一份，别维护第二套验证器。
 */
export function validateProgram(ref) {
  const program = resolveProgram(ref);
  validateReferences(program);
  const executables = program.steps.map((step) => {
    const capability = (() => { try { return getExecutable(step.capability); } catch { return null; } })();
    return { step, capability };
  });
  const inputs = new Map();
  const walk = (value) => {
    if (typeof value === 'string') {
      const match = /^\$input\.([^.]+)/.exec(value);
      if (match) inputs.set(match[1], true);
      return;
    }
    if (Array.isArray(value)) { for (const item of value) walk(item); return; }
    if (value && typeof value === 'object') { for (const item of Object.values(value)) walk(item); }
  };
  for (const step of program.steps) { walk(step.input ?? {}); walk(step.map ?? null); }
  const effects = { net: 0, fs: 0, pure: 0 };
  const boundaries = {};
  const commits = [];
  let modelCalls = 0;
  let modelCallsLowerBound = false;
  let writes = 0;
  for (const { step, capability } of executables) {
    if (!capability) continue;
    if (capability.effect === 'net') {
      modelCalls += 1;
      if (step.map) modelCallsLowerBound = true;
    }
    if (capability.writes === true) writes += 1;
    boundaries[capability.boundary] = (boundaries[capability.boundary] ?? 0) + 1;
    effects[capability.effect] = (effects[capability.effect] ?? 0) + 1;
    if (capability.boundary === 'commit') commits.push({ step: step.id, capability: capability.id });
  }
  const last = executables[executables.length - 1];
  const outputFields = Object.keys(last?.capability?.outputSchema?.properties ?? {});
  // 交付前先验收：有 commit 却没有在它之前的 verify 步骤，给一条提醒（不拦，历史工作流可能就这么写的）
  const warnings = [];
  const commitIndex = program.steps.findIndex((step) => {
    try { return getExecutable(step.capability).boundary === 'commit'; } catch { return false; }
  });
  if (commitIndex >= 0) {
    const verifiedBefore = program.steps.slice(0, commitIndex).some((step) => {
      try { return getExecutable(step.capability).boundary === 'verify'; } catch { return false; }
    });
    if (!verifiedBefore) warnings.push({ code: 'COMMIT_BEFORE_VERIFY', message: `第 ${commitIndex + 1} 步是 commit，但前面没有 verify 步骤；先验收再交付` });
  }
  return {
    ok: true,
    id: program.id,
    steps: program.steps.map((step) => ({ id: step.id, capability: step.capability })),
    stepCount: program.steps.length,
    inputs: [...inputs.keys()],
    effects,
    boundaries,
    commits,
    effects,
    writes,
    modelCalls,
    ...(modelCallsLowerBound ? { modelCallsAtLeast: true } : {}),
    outputFields,
    ...(warnings.length > 0 ? { warnings } : {}),
    lastStep: last?.step?.id ?? null,
  };
}

function validateReferences(program) {
  const known = new Map();
  const firstType = (schema) => {
    const type = schema?.type;
    return Array.isArray(type) ? type[0] : type;
  };
  // string 位置接受任何上游（模板拼接是常态）；其余只接受同名或可隐式转换的类型。
  const accepts = (down, up) => {
    if (!down || !up) return true;
    if (down === 'string') return true;
    if (down === up) return true;
    if (down === 'number' && up === 'integer') return true;
    return false;
  };

  for (const [index, step] of program.steps.entries()) {
    const capability = getExecutable(step.capability);
    const properties = capability.outputSchema?.properties ?? {};
    const fields = Object.keys(properties);
    const walk = (value, at, schema) => {
      if (typeof value === 'string') {
        if (!value.startsWith('$steps.')) return;
        const rest = value.slice('$steps.'.length);
        const dot = rest.indexOf('.');
        const stepId = dot === -1 ? rest : rest.slice(0, dot);
        const tail = dot === -1 ? '' : rest.slice(dot + 1);
        if (!known.has(stepId)) {
          const err = new Error(`PROGRAM_REF_UNRESOLVED:${at} 引用了步骤 ${stepId}，但它不在前面（步骤必须按顺序引用）`);
          err.retryable = false;
          throw err;
        }
        if (tail === '' || tail === 'output') return;
        if (!tail.startsWith('output.')) {
          const err = new Error(`PROGRAM_REF_UNRESOLVED:${at} 只能引用 output，不能引用 ${tail}`);
          err.retryable = false;
          throw err;
        }
        const field = tail.slice('output.'.length);
        // 静态检查只看第一段字段名：items[0].path 的第一段是 items
        const first = field.split('.')[0].replace(/\[[^\]]*\]/g, '');
        const upstream = known.get(stepId);
        if (upstream.fields && !upstream.fields.includes(first)) {
          const err = new Error(
            `PROGRAM_REF_UNRESOLVED:${at} 引用了 ${stepId}.output.${field}，但 ${stepId} 的输出只有：${upstream.fields.join('、')}`,
          );
          err.retryable = false;
          throw err;
        }
        // 类型兼容：只在能静态确定时查，避免误杀模板拼接（下游 string 一律放行）。
        const upType = firstType(upstream.properties?.[first]);
        const downType = firstType(schema);
        if (!accepts(downType, upType)) {
          const err = new Error(
            `PROGRAM_TYPE_MISMATCH:${at} 需要 ${downType}，但 ${stepId}.output.${first} 是 ${upType}`,
          );
          err.retryable = false;
          throw err;
        }
        return;
      }
      if (Array.isArray(value)) {
        value.forEach((item, itemIndex) => walk(item, `${at}[${itemIndex}]`, schema?.items));
        return;
      }
      if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) walk(item, `${at}.${key}`, schema?.properties?.[key]);
      }
    };
    walk(step.input ?? {}, `steps[${index}].input`, capability.inputSchema);
    // map 的 over 也允许引用前面步骤的输出，同样要静态检查。
    if (step.map) walk(step.map, `steps[${index}].map`, null);
    known.set(step.id, { fields, properties });
  }
}

function resolveProgram(ref) {
  // 字符串：从程序库里取（programs/ 目录加载的，或注册过的）
  if (typeof ref === 'string') return getProgram(ref);
  // 对象：运行时提交的内联程序（主任自由组合的入口）
  if (ref && typeof ref === 'object' && !Array.isArray(ref)) {
    const id =
      typeof ref.id === 'string' && ref.id.trim() !== ''
        ? ref.id.trim()
        : `inline-${safeProgramHash(ref.steps).slice(0, 8)}`;
    return normalizeProgram(id, { title: '内联程序', version: '0.0.0', inline: true }, ref, loadInstances());
  }
  throw new Error(`UNKNOWN_PROGRAM:${String(ref)}`);
}

/**
 * 起一次运行。程序可以是库里的 id，也可以是运行时提交的 { id?, steps } 对象。
 * 返回 { runId, done }：runId 在目录建好时就可用，done 是跑到结束才 resolve 的 Promise<summary>。
 * 拆成两段是为了「拿到号就能取消」。
 * options.timeoutMs / stepTimeoutMs 覆盖整次运行与单步超时。
 */
async function startRunLocal(programRef, input = {}, options = {}) {
  await ensureRecovered();
  const program = resolveProgram(programRef); // 不存在/不合格在这里就抛
  try {
    validateReferences(program); // 引用写错也在这里就抛，不要等跑到那一步
  } catch (error) {
    // 校验器自己走不下去（比如输入里有会抛错的 getter / Proxy）时不要把程序拒掉，
    // 那种情况留给执行期暴露（crash 语义归 summary.crash）
    // 校验器抛出的 PROGRAM_* 都是可以静态判定的错，直接拒；其他异常（getter/Proxy）留给执行期。
    if (String(error?.message ?? '').startsWith('PROGRAM_')) throw error;
  }
  const programId = program.id;
  // 续跑：把上一次运行里已经成功的步骤原样继承进来（id 必须按位置对得上）
  const inherited = Array.isArray(options.inherited) ? options.inherited : [];
  for (let index = 0; index < inherited.length; index += 1) {
    const expected = program.steps[index]?.id;
    const actual = inherited[index]?.id;
    if (!expected || expected !== actual) {
      throw new Error(`RESUME_MISMATCH:第 ${index + 1} 步对不上——旧运行是 ${actual ?? '(无)'}，这份程序是 ${expected ?? '(无)'}`);
    }
  }
  const resumedFrom = typeof options.resumedFrom === 'string' ? options.resumedFrom : null;
  const { runId, dir } = await withAllocLock(allocateRun);

  const inputDir = path.join(dir, 'input');
  const stagingDir = path.join(dir, 'staging');
  const logsDir = path.join(dir, 'logs');
  // 输出区不属于某一次运行的内部目录，按 data/output/<runId> 分开放
  const outputDir = path.join(dataRoot(), 'output', runId);
  await fs.mkdir(inputDir, { recursive: true });
  await fs.mkdir(stagingDir, { recursive: true });
  await fs.mkdir(logsDir, { recursive: true });
  await fs.mkdir(outputDir, { recursive: true });
  await fs.writeFile(path.join(inputDir, 'input.json'), JSON.stringify(input, null, 2), 'utf8');
  // 把这次实际跑的程序落进 run 目录：内联程序如果不存盘，事后就说不清「这份结果是谁产出的」
  // 程序里可能有 getter / Proxy 这种不可序列化的输入，留档失败不能把整个 run 拖死。
  let archived;
  try {
    archived = JSON.stringify({ id: program.id, manifest: program.manifest ?? {}, steps: program.steps }, null, 2);
  } catch {
    archived = JSON.stringify({ id: program.id, unarchiveable: true }, null, 2);
  }
  await fs.writeFile(path.join(dir, 'program.json'), archived, 'utf8');

  const startedAt = nowIso();
  const programHash = safeProgramHash(program.steps);
  // 配置与读根在这里定格：面板同一个进程里有多个工作区，环境变量会被下一个请求改掉；
  // 跑一次要 5 分钟的工作流不该中途换到别的工作区的模型端点上去。
  const configSnapshot = options.config ?? loadConfig();
  const readRoots = options.readRoots
    ?? String(getEnv('READ_ROOTS') ?? '').split(/[;,]/).map((item) => item.trim()).filter(Boolean);
  const stepTimeoutDefault = options.stepTimeoutMs
    ?? (Number(getEnv('STEP_TIMEOUT_MS')) || 0);
  const wsRootNow = currentWorkspaceRoot();
  const workshopRoot = wsRootNow ? path.resolve(wsRootNow) : null;
  const runTimeoutMs =
    options.timeoutMs ?? (Number(getEnv('RUN_TIMEOUT_MS')) > 0 ? Number(getEnv('RUN_TIMEOUT_MS')) : 0);

  // run.json 是给「另一个进程 / 重启后的自己」看的：pid、程序哈希、步骤名册
  await fs.writeFile(
    path.join(dir, 'run.json'),
    JSON.stringify(
      {
        runId,
        programId,
        pid: process.pid,
        startedAt,
        programHash,
        workshopRoot,
        runTimeoutMs,
        resumedFrom,
        steps: program.steps.map((step) => ({ id: step.id, capability: step.capability })),
        exec: 'inprocess',
      },
      null,
      2,
    ),
    'utf8',
  );

  const record = {
    runId,
    programId,
    programHash,
    workshopRoot,
    resumedFrom,
    dir,
    inputDir,
    stagingDir,
    outputDir,
    logsDir,
    status: 'pending',
    startedAt,
    endedAt: null,
    timedOut: false,
    runTimeoutMs,
    config: configSnapshot,
    // 只留模型名（不含 key）：事后能证明这次跑的是哪个模型
    model: typeof configSnapshot?.llm?.model === 'string' ? configSnapshot.llm.model : null,
    readRoots,
    stepTimeoutDefault,
    steps: program.steps.map((step) => ({ id: step.id, capability: step.capability, status: 'pending' })),
    controller: new AbortController(),
    events: new EventLog(path.join(logsDir, 'events.jsonl')),
  };
  runs.set(runKeyOf(runId), record);

  let timerId;
  if (runTimeoutMs > 0) {
    timerId = setTimeout(() => {
      record.timedOut = true;
      record.controller.abort();
    }, runTimeoutMs);
  }

  const done = execute(record, program, input, options).finally(() => clearTimeout(timerId));
  record.done = done;
  return { runId, done };
}

/**
 * 续跑：拿一次已经失败的运行，把已经成功的步骤原样继承，从第一个没成功的步骤接着跑。
 * 为什么需要：一条 20 步的工作流跑到第 15 步因为一个参数写错失败，重跑整条要再烧 15 次模型调用。
 * 续跑会生成新的 runId（旧 run 不动，审计链不断），summary 里带 resumedFrom。
 * options.patch = { stepId: { 输入字段: 值 } }：把失败那步的输入补上或改掉。
 */
export async function resumeRun(runId, options = {}) {
  assertRunId(runId);
  await ensureRecovered();
  const dir = runDirOf(runId);
  const summary = await getSummary(runId);
  if (summary.status === 'succeeded') throw new Error(`RUN_ALREADY_SUCCEEDED:${runId}`);
  // 续跑只接受终态：对正在跑/刚起跑/正在取消的 run 续跑，会把同样的步骤再启动一遍，
  // 有副作用的步骤（promote-file）会重复交付。
  if (summary.status === 'running' || summary.status === 'pending' || summary.status === 'cancelling') {
    throw new Error(`RUN_NOT_RESUMABLE:${runId} 现在是 ${summary.status}；只能续跑 failed / cancelled / abandoned 的运行（要停就先 cancel）`);
  }

  // 外部写操作结果不确定（OUTCOME_UNKNOWN）：远程可能已经生效，不能盲目重发；
  // 必须先核对（查询接口/人工确认），确认后由调用方显式 acknowledgeUnknown:true 才允许续跑。
  const unknownStep = (summary.steps ?? []).find((step) => step.status !== 'succeeded'
    && (step.errorCode === 'OUTCOME_UNKNOWN' || String(step.error ?? '').startsWith('OUTCOME_UNKNOWN')));
  if (unknownStep && options.acknowledgeUnknown !== true) {
    throw new Error(`RESUME_NEEDS_RECONCILIATION:${runId}:${unknownStep.id}（上次外部操作结果不确定，可能已生效；先核对再续跑，确认后传 acknowledgeUnknown）`);
  }

  const archived = await readJsonFile(path.join(dir, 'program.json'));
  if (!archived || !Array.isArray(archived.steps) || archived.unarchiveable === true) {
    throw new Error(`PROGRAM_ARCHIVE_UNUSABLE:${runId}（旧运行没留下可用的程序）`);
  }
  const input = (await readJsonFile(path.join(dir, 'input', 'input.json'))) ?? {};

  const fromIndex = summary.steps.findIndex((step) => step.status !== 'succeeded');
  if (fromIndex < 0) throw new Error(`NOTHING_TO_RESUME:${runId}（每一步都成功了）`);

  const inherited = [];
  for (let index = 0; index < fromIndex; index += 1) {
    const step = summary.steps[index];
    if (step.output === undefined) {
      throw new Error(`RESUME_OUTPUT_MISSING:${step.id}（第 ${index + 1} 步没有输出，不能继承）`);
    }
    const output = await hydrateOutput(dir, step.output);
    inherited.push({ id: step.id, capability: step.capability, output });
  }

  const patches = options.patch && typeof options.patch === 'object' ? options.patch : null;
  const steps = archived.steps.map((step) => {
    const patch = patches?.[step.id];
    if (!patch || typeof patch !== 'object') return step;
    return { ...step, input: { ...(step.input ?? {}), ...patch } };
  });

  const started = await startRun(
    { id: archived.id ?? summary.programId, manifest: archived.manifest ?? {}, steps },
    input,
    { ...options, inherited, resumedFrom: runId },
  );
  return { ...started, resumedFrom: runId, fromStepIndex: fromIndex, inherited: inherited.map((item) => item.id) };
}

// 摘要缓存：面板每几百毫秒扫一次 listRuns，一次要读几十份 summary.json。
// 摘要一旦写盘就不再变（只有 recoverRuns 会补写），所以按 mtime + 大小认脸就够，
// 不用每次 Parse 一遍。上限到了整表清空，别让它变成内存泄漏。
const summaryCache = new Map();
const SUMMARY_CACHE_MAX = 400;

async function readSummaryFile(file) {
  const stat = await fs.stat(file);
  const hit = summaryCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.summary;
  const summary = JSON.parse(await fs.readFile(file, 'utf8'));
  if (summaryCache.size >= SUMMARY_CACHE_MAX) summaryCache.clear();
  summaryCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, summary });
  return summary;
}

async function summaryFromDisk(runId) {
  const file = path.join(runDirOf(runId), 'logs', 'summary.json');
  try {
    return await readSummaryFile(file);
  } catch (err) {
    if (err.code === 'ENOENT') {
      // 独立进程还在跑：没有 summary 不等于没有这次运行，用事件日志现拼一份运行中的状态
      const live = await liveSummaryFromDisk(runId).catch(() => null);
      if (live) return live;
      throw new Error(`UNKNOWN_RUN:${runId}`);
    }
    throw err;
  }
}

// 从 events.jsonl 还原每一步最后一次状态：进程死掉时这是唯一可靠的过程记录
function statusesFromEvents(events) {
  const last = new Map();
  for (const event of events) {
    if (typeof event?.stepId !== 'string') continue;
    last.set(event.stepId, event);
  }
  return last;
}

async function readEventsOf(runDir) {
  try {
    const text = await fs.readFile(path.join(runDir, 'logs', 'events.jsonl'), 'utf8');
    return text
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function synthesizeSummary(runId, dir, meta, status) {
  const events = await readEventsOf(dir);
  const last = statusesFromEvents(events);
  const names = Array.isArray(meta?.steps) && meta.steps.length > 0
    ? meta.steps
    : [...last.values()].map((event) => ({ id: event.stepId, capability: event.capability }));

  const steps = names.map((step) => {
    const event = last.get(step.id);
    const item = { id: step.id, capability: step.capability, status: 'skipped' };
    if (!event) return item;
    if (event.status === 'succeeded') item.status = 'succeeded';
    else if (event.status === 'failed') {
      item.status = 'failed';
      item.error = event.error;
      item.errorCode = event.errorCode ?? errorCodeOf(event.error);
    } else if (event.status === 'cancelled') item.status = 'cancelled';
    else if (event.status === 'skipped') item.status = 'skipped';
    else item.status = status === 'cancelled' ? 'cancelled' : 'abandoned';
    if (event.output !== undefined) item.output = event.output;
    return item;
  });

  const startedAt = meta?.startedAt ?? events[0]?.at ?? nowIso();
  const summary = {
    runId,
    programId: meta?.programId,
    programHash: meta?.programHash,
    status,
    startedAt,
    endedAt: events.at(-1)?.at ?? nowIso(),
    reason: status === 'cancelled' ? 'cancel-requested' : 'process-gone',
    steps,
  };
  // 进程没了是一种可能，但「为什么没的」决定了下一步能干什么。
  // 取消标记 → 用户自己停的；没有取消标记 → worker 自己死了（崩溃 / 被外部结束 / 宿主被清场），
  // 后者要把「跑到第几步」写清楚，不然只剩一句 abandoned 查不下去。
  if (status !== 'cancelled') {
    summary.crash = 'WORKER_PROCESS_GONE';
    const lastEvent = events.at(-1);
    if (lastEvent?.stepId) {
      summary.crashDetail = `最后一条事件：步骤 ${lastEvent.stepId} 的 ${lastEvent.status}`
        + (lastEvent.index !== undefined ? `（map 第 ${lastEvent.index} 个元素）` : '')
        + (lastEvent.error ? `，错误 ${lastEvent.error}` : '');
    }
  }
  return summary;
}

/**
 * 补遗留 run 的摘要：没有 summary.json 的 run 目录，如果 run.json 里的 pid 已经不在，
 * 就按 cancel.json 是否存在补成 cancelled / abandoned。进程还活着的一律不碰。
 * 返回本次补了哪些。
 */
export async function recoverRuns() {
  let names = [];
  try {
    names = await fs.readdir(runsRoot());
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }

  const recovered = [];
  for (const name of names) {
    if (!RUN_ID_RE.test(name)) continue;
    const dir = path.join(runsRoot(), name);
    const summaryFile = path.join(dir, 'logs', 'summary.json');
    if (await existsFile(summaryFile)) {
      // 摘要存在但坏了（半截 JSON、断电）时按缺失处理，重新合成一份，别让它一直读不出来
      try {
        JSON.parse(await fs.readFile(summaryFile, 'utf8'));
        continue;
      } catch {
        await fs.rm(summaryFile, { force: true }).catch(() => {});
      }
    }

    // 本进程里还在跑的 run 一律不碰：它没有 summary，是因为还没跑完
    if (runs.has(runKeyOf(name))) continue;

    const meta = await readJsonFile(path.join(dir, 'run.json'));
    // 别的进程还活着的也不补
    if (meta?.pid && meta.pid !== process.pid && isAlive(meta.pid)) continue;

    const cancelled = await existsFile(path.join(dir, 'logs', 'cancel.json'));
    const summary = await synthesizeSummary(name, dir, meta, cancelled ? 'cancelled' : 'abandoned');
    await writeFileAtomic(summaryFile, JSON.stringify(summary, null, 2));
    recovered.push({ runId: name, status: summary.status });
  }
  return recovered;
}

async function ensureRecovered() {
  const root = dataRoot();
  if (!recoverPromises.has(root)) recoverPromises.set(root, recoverRuns().catch(() => []));
  await recoverPromises.get(root);
}

async function getSummary(runId) {
  assertRunId(runId);
  const record = runs.get(runKeyOf(runId));
  if (record?.summary) return record.summary;
  return summaryFromDisk(runId);
}

// summary 里被挪走的大输出，取结果时按 ref 读回来
async function hydrateOutput(runDir, output) {
  if (!output || output.elided !== true || typeof output.ref !== 'string') return output;
  try {
    const raw = JSON.parse(await fs.readFile(path.join(runDir, output.ref), 'utf8'));
    return raw.output;
  } catch {
    return output;
  }
}

/** 看一次运行：summary + 当前状态。本进程在跑就走内存，跑完/别的进程就跑磁盘。
 *  默认只给摘要：每步的状态、耗时、错误、输出大小；大输出留在盘上，要全文用 result 取。
 *  以前默认把每步 output 全搬回来，Agent平均每次 run 要轮询 2.4 次 inspect，每次都在搬同样的东西。
 */
function summarizeOutput(output) {
  if (output === undefined) return undefined;
  if (output === null || typeof output !== 'object') return { value: String(output).slice(0, 200) };
  const out = {};
  for (const [key, value] of Object.entries(output)) {
    if (typeof value === 'string') out[key] = value.length > 200 ? `${value.slice(0, 200)}…` : value;
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (Array.isArray(value)) out[key] = `[${value.length} 项]`;
    else if (value && typeof value === 'object') out[key] = '{…}';
  }
  return out;
}

export async function inspectRun(runId, options = {}) {
  assertRunId(runId);
  await ensureRecovered();
  const record = runs.get(runKeyOf(runId));
  if (record && !record.summary) {
    const summary = await buildSummary(record);
    return { state: record.status, live: true, summary: options.verbose === true ? summary : trimSummary(summary) };
  }
  const summary = record?.summary ?? (await summaryFromDisk(runId));
  // 独立进程在跑时这份 summary 是从事件日志现拼的：如实标 live，别让调用方以为已经结束
  const live = summary?.live === true;
  return { state: summary.status, live, summary: options.verbose === true ? summary : trimSummary(summary) };
}

/**
 * 等一次运行结束：本进程的 run 直接等它的完成 promise（事件驱动，不轮询）；
 * 别的进程的 run 只能看盘，按 120ms→1s 退避读 summary.json。
 * 超时不等于失败：返回 timedOut=true 与当前进度，让调用方决定继续等还是先干别的。
 */
export async function waitRun(runId, options = {}) {
  assertRunId(runId);
  await ensureRecovered();
  const startedMs = Date.now();
  const asked = Number(options.timeoutMs);
  const timeoutMs = Number.isFinite(asked) ? Math.max(0, Math.min(60_000, asked)) : 30_000;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const record = runs.get(runKeyOf(runId));
  // 取消「这一次等待」不等于取消任务：AbortSignal 只结束等待本身，
  // 底层 run 继续跑（要停任务得显式 cancelRun）。回执里 aborted=true 说明是这个原因提前返回。
  const waitSignal = options.signal ?? null;

  const finish = async (timedOut) => ({
    waitedMs: Date.now() - startedMs,
    timedOut,
    ...(waitSignal?.aborted ? { aborted: true } : {}),
    ...(await inspectRun(runId)),
  });

  if (record) {
    if (record.summary || record.status !== 'running') return finish(false);
    if (timeoutMs === 0) return finish(true);
    if (record.done) {
      // 定时器与 abort 监听都必须能清掉：
      //   - race 结束后那个 setTimeout 还挂在事件循环上，会让进程陪着空等到超时；
      //   - abort 监听器以前只靠 { once: true }，任务先完成 / 先超时时它永远不触发，
      //     同一个 signal 反复 wait 就会一直往上叠闭包（泄漏 + MaxListeners 警告）。
      let timer = null;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      });
      const abortPromise = abortedPromise(waitSignal);
      try {
        await Promise.race([record.done.catch(() => {}), timeout, abortPromise.promise]);
      } finally {
        clearTimeout(timer);
        abortPromise.dispose();
      }
      if (waitSignal?.aborted) return finish(false);
      return finish(!record.summary && record.status === 'running');
    }
    // 没有 done（理论上不会发生）时退化成读盘循环
  }

  // 跨进程：读 summary.json，退避轮询；已结束就立刻回
  let delay = 120;
  for (;;) {
    if (waitSignal?.aborted) return finish(false);
    const summary = await summaryFromDisk(runId).catch(() => null);
    if (summary && summary.status !== 'running') return finish(false);
    // 独立 worker 进程没了却没留下 summary：当场补一份（abandoned/cancelled），
    // 否则等待方会一直停在 running 上，只能自己超时。
    if (summary?.live === true) {
      const meta = await readJsonFile(path.join(runDirOf(runId), 'run.json'));
      const pid = Number(meta?.pid);
      if (meta && !(Number.isInteger(pid) && pid > 0 && isAlive(pid))) {
        await recoverRuns().catch(() => []);
      }
    }
    const left = timeoutMs - (Date.now() - startedMs);
    if (left <= 0) return finish(true);
    await sleep(Math.min(delay, left));
    delay = Math.min(1000, Math.round(delay * 1.5));
  }
}

/** 只用于「等待」的 abort：信号触发时 resolve，不影响被等待的任务。 */
/**
 * 只用于「等待」的 abort：信号触发时 resolve，不影响被等待的任务。
 * 返回 { promise, dispose }：dispose 必须在等待结束时调用（成功、超时、被取消都要调），
 * 否则未触发的监听器会一直挂在 signal 上。
 */
function abortedPromise(signal) {
  if (!signal) return { promise: new Promise(() => {}), dispose: () => {} };
  if (signal.aborted) return { promise: Promise.resolve(), dispose: () => {} };
  let onAbort = null;
  const promise = new Promise((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener('abort', onAbort);
  });
  return {
    promise,
    dispose: () => {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      onAbort = null;
    },
  };
}

function trimSummary(summary) {
  return {
    ...summary,
    // digest=true 是给调用方的明示：steps[].output 只是摘要（数组变成「[N 项]」、长文本截断、
    // 嵌套对象变成「{…}」），要真实输出必须用 result 按步取。以前没有这个标记，
    // 「[3 项]」看着像数据却是个字符串，Agent 拿它去拼下游参数只会得到字面量。
    outputDigest: true,
    steps: summary.steps.map((step) => (step.output === undefined
      ? step
      : { ...step, output: summarizeOutput(step.output) })),
  };
}

/** 两次运行的并列对比：逐步状态、耗时、错误与可读输出；不判断谁更好，只摆事实。 */
export async function compareRuns(runA, runB) {
  assertRunId(runA);
  assertRunId(runB);
  await ensureRecovered();
  const [left, right] = await Promise.all([getSummary(runA), getSummary(runB)]);
  const textOf = (value) => {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'object') {
      const preferred = ['text', 'data', 'svg', 'path', 'ok'];
      for (const key of preferred) {
        if (typeof value[key] === 'string') return value[key];
      }
      return JSON.stringify(value);
    }
    return String(value);
  };
  const collect = async (summary) => {
    const steps = [];
    for (const step of summary.steps ?? []) {
      let output = step.output;
      if (step.status === 'succeeded') {
        const result = await getResult(summary.runId, { stepId: step.id }).catch(() => null);
        if (result && result.output !== undefined) output = result.output;
      }
      steps.push({
        id: step.id,
        capability: step.capability,
        status: step.status,
        durationMs: step.durationMs ?? null,
        attempts: step.attempts ?? 1,
        error: step.error ?? '',
        outputText: textOf(output).slice(0, 2000),
      });
    }
    return { runId: summary.runId, programId: summary.programId, status: summary.status, usage: summary.usage ?? null, steps };
  };
  const [a, b] = await Promise.all([collect(left), collect(right)]);
  const ids = [...new Set([...a.steps.map((step) => step.id), ...b.steps.map((step) => step.id)])];
  const rows = ids.map((id) => ({
    id,
    a: a.steps.find((step) => step.id === id) ?? null,
    b: b.steps.find((step) => step.id === id) ?? null,
  }));
  return { a, b, rows };
}

/** 取最后一步的结果：成功给 output（大输出已还原），失败给 error。 */
export async function getResult(runId, options = {}) {
  assertRunId(runId);
  await ensureRecovered();
  const summary = await getSummary(runId);
  const wanted = typeof options.stepId === 'string' && options.stepId !== '' ? options.stepId : null;
  const picked = wanted ? summary.steps.find((step) => step.id === wanted) : null;
  if (wanted && !picked) throw new Error(`NOT_FOUND:${runId} 里没有步骤 ${wanted}（可用：${summary.steps.map((step) => step.id).join('、')}）`);
  const last = picked ?? [...summary.steps].reverse().find((step) => step.status === 'succeeded' || step.status === 'failed');
  if (!last) return { runId, stepId: null, status: summary.status, output: null, error: null };
  if (last.status === 'succeeded') {
    const output = await hydrateOutput(runDirOf(runId), last.output ?? null);
    return { runId, stepId: last.id, status: 'succeeded', output, error: null };
  }
  return { runId, stepId: last.id, status: 'failed', output: null, error: last.error ?? 'unknown' };
}

/**
 * 工作区总览：最近的运行，按 runId 倒序。
 * 主任要「宏观把握」，就得能一眼看到工作区里在跑什么、跑到哪一步、有没有失败，
 * 而不是逐个 runId 去 inspect。
 */
export async function listRuns(limit = 20) {
  await ensureRecovered();
  let entries = [];
  try {
    entries = await fs.readdir(runsRoot(), { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return { runs: [], workshopRoot: currentWorkspaceRoot() ?? null };
    throw err;
  }
  const ids = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().reverse().slice(0, Math.max(1, Math.min(200, limit)));
  const list = [];
  for (const runId of ids) {
    // 还在本进程里跑的 run 没有 summary.json，以前会被当「不存在」跳过：
    // 面板刚点完运行，列表里反而看不到这次运行。改成直接报它记录里的实时状态。
    const live = runs.get(runKeyOf(runId));
    if (live && !live.summary) {
      list.push({
        runId,
        status: live.status,
        programId: live.programId ?? null,
        startedAt: live.startedAt ?? null,
        endedAt: null,
        live: true,
        steps: live.steps.map((step) => ({ id: step.id, capability: step.capability, status: step.status, durationMs: step.durationMs ?? null })),
      });
      continue;
    }
    let summary;
    try {
      summary = await readSummaryFile(path.join(runDirOf(runId), 'logs', 'summary.json'));
    } catch {
      // 独立进程跑着、还没写 summary：按事件日志现拼一份运行中的状态，别当它不存在
      summary = await liveSummaryFromDisk(runId).catch(() => null);
      if (!summary) continue;
    }
    list.push({
      runId,
      status: summary.status,
      programId: summary.programId ?? null,
      startedAt: summary.startedAt ?? null,
      endedAt: summary.endedAt ?? null,
      steps: summary.steps.map((step) => ({ id: step.id, capability: step.capability, status: step.status, durationMs: step.durationMs ?? null })),
    });
  }
  const wsRootList = currentWorkspaceRoot();
  return { runs: list, workshopRoot: wsRootList ? path.resolve(wsRootList) : null };
}

/**
 * 取消：只做 run 级合作取消，不再按 pid 结束进程。
 * 为什么：run.json 里的 pid 可能是 MCP 服务或面板，它们同时承载多条 run，
 * 杀一个进程会把别人的任务一起带走。
 *   - 本进程的 run：写取消标记 + abort，等它真的结束后按 summary 如实报。
 *   - 别的进程的 run：只写标记，目标进程在下一步开始前会看到（runner 每步都查）。
 * 取消请求 ≠ 已取消：没确认停下就报 cancelling，让调用方去 inspect。
 */
export async function cancelRun(runId, options = {}) {
  assertRunId(runId);
  await ensureRecovered();
  const dir = runDirOf(runId);
  const record = runs.get(runKeyOf(runId));

  if (record && !record.summary) {
    await writeCancelFlag(dir);
    record.controller.abort();
    // 等一会儿确认真的停了；超时就如实说「还在停」
    const waitMs = Number.isFinite(options.waitMs) ? Math.max(0, options.waitMs) : 5000;
    if (record.done) {
      await Promise.race([
        record.done.catch(() => {}),
        new Promise((resolve) => { const timer = setTimeout(resolve, waitMs); timer.unref?.(); }),
      ]);
    }
    const status = record.summary?.status ?? record.status;
    return {
      runId,
      status,
      cancelRequested: true,
      cancelled: status === 'cancelled',
      ...(status === 'cancelled' ? {} : { note: '取消请求已生效，任务还没完全停下；用 inspect 看 status' }),
    };
  }

  if (await existsFile(path.join(dir, 'logs', 'summary.json'))) {
    const summary = record?.summary ?? (await summaryFromDisk(runId));
    // 已经到终态：没发出新的取消请求（cancelRequested=false），但结果确实是 cancelled 时
    // cancelled 应为 true（之前一律 false，调用方无法区分「已取消」和「没法取消」）。
    return { runId, status: summary.status, cancelRequested: false, cancelled: summary.status === 'cancelled' };
  }

  const meta = await readJsonFile(path.join(dir, 'run.json'));
  if (!meta) throw new Error(`UNKNOWN_RUN:${runId}`);

  await writeCancelFlag(dir);
  // 取消分两类宿主，能不能强制结束全看这个：
  //   - run 专属 worker（run.json 带 exec:'worker'）：那个 pid 只为这一条 run 存在，结束它不会牵连别的任务；
  //   - 共享宿主（MCP 服务 / 面板 / CLI 进程）：同一个 pid 可能同时承载多条 run，
  //     绝不能用杀进程代替取销——那会把别人的任务一起带走。这种情况只写标记，等它下一步自己停。
  // 默认两者都先只用合作取销；结束 worker 进程树要显式 options.kill === true。
  const pid = Number(meta.pid);
  const dedicatedWorker = meta.exec === 'worker';
  const waitMs = Number.isFinite(options.waitMs) ? Math.max(0, options.waitMs) : 3000;
  const alive = Number.isInteger(pid) && pid > 0 && isAlive(pid);
  const settled = await waitForTerminal(runId, alive ? Math.min(1500, waitMs) : 200);
  if (settled) return { runId, status: settled.status, cancelRequested: true, cancelled: settled.status === 'cancelled' };
  const forced = alive && dedicatedWorker && options.kill === true;
  if (forced) {
    await killTree(pid);
    await waitForTerminal(runId, 1500);
    await recoverRuns().catch(() => []);
    const afterKill = await summaryFromDisk(runId).catch(() => null);
    const killedStatus = afterKill?.status ?? 'cancelling';
    return {
      runId,
      status: killedStatus,
      cancelRequested: true,
      cancelled: killedStatus === 'cancelled',
      killed: true,
      ...(killedStatus === 'cancelled' ? {} : { note: '已结束 worker 进程，摘要还没补完；用 inspect 看 status' }),
    };
  }
  // 没确认停下就是 cancelling，不能报 cancelled：任务此时确实还在跑（或者卡在接不住 signal 的能力里）。
  const note = alive && dedicatedWorker
    ? '取消请求已写入，worker 还没在步骤边界停下；用 inspect 看 status，仍不停可再发 cancel {kill:true} 结束这个 run 的 worker 进程树'
    : '取消请求已写入，宿主进程还在跑（共享进程不杀）；用 inspect 看 status';
  return {
    runId,
    status: 'cancelling',
    cancelRequested: true,
    cancelled: false,
    ...(alive ? { hostAlive: true } : {}),
    note,
  };
}

/* ---------------- 每 run 一个 detached worker：生命周期与 Agent/MCP 解耦 ---------------- */

/**
 * 这条程序能不能交给独立 worker：程序里每一步都是标准能力（service.mjs 注册的那批）。
 * 测试或临时进程自己注册的能力只活在当前进程，交给 worker 必然 UNKNOWN_CAPABILITY，只能本进程跑。
 * 环境变量 MY_WORKSHOP_INPROCESS=1 / 0 可以强制开关（排障用）。
 */
/**
 * 一个 Capability 能否交给独立 Worker 执行（Worker 自己重建运行环境）：
 *   - 标准本地能力（native / llm，service 注册）→ 可以；
 *   - MCP 远程能力（provider.type === 'mcp' 且有 server/tool）→ 可以：
 *     Worker 进程自己读 mcp-servers.json、连 Server、注册远程能力（不再依赖父进程的 Manager）；
 *   - 其它（测试/临时进程注册的自定义能力，只活在本进程）→ 不可以，只能本进程执行，
 *     run.json 明确记 exec:'inprocess'（不伪装成独立 Worker）。
 */
export function isDetachableCapability(id) {
  let def = null;
  try {
    def = getExecutable(id);
  } catch {
    return false;
  }
  if (isStandardCapability(id)) return true;
  if (def.provider?.type === 'mcp' && typeof def.provider.server === 'string' && typeof def.provider.tool === 'string') return true;
  return false;
}

function shouldDetach(programRef) {
  const asked = getEnv('INPROCESS');
  if (asked === '1') return false;
  if (asked === '0') return true;
  let program = null;
  try {
    program = resolveProgram(programRef);
  } catch {
    return false; // 程序本身不合格：交给本进程路径抛原始错误，错误信息不变
  }
  if (!program.steps.every((step) => isDetachableCapability(step.capability))) return false;
  // 能不能被 worker 完整读回去，是交给独立进程的前提。
  // 为什么必须在这里查：父进程只把程序写进 program.json，worker 从盘上读回来再跑；
  // 遇到 getter / Proxy 这类不可序列化的输入，序列化会抛错，worker 那头拿到的就是残档，
  // 真实的失败点（哪一步、什么错）全部丢失，只剩一句「spec 缺失」。
  // 这种程序只能在当前进程里跑，让错误在现场暴露（crash 语义归 summary.crash）。
  try {
    JSON.stringify({ id: program.id, manifest: program.manifest ?? {}, steps: program.steps });
  } catch {
    return false;
  }
  return true;
}

/** 起一次运行：默认交给独立 worker 进程，本进程只拿 runId 与「等到它结束」的 promise。 */
export async function startRun(programRef, input = {}, options = {}) {
  const forced = typeof options.detach === 'boolean' ? options.detach : null;
  const detach = forced === null ? shouldDetach(programRef) : forced;
  if (!detach) return startRunLocal(programRef, input, options);
  return startRunDetached(programRef, input, options);
}

async function startRunDetached(programRef, input = {}, options = {}) {
  const program = resolveProgram(programRef);
  try {
    validateReferences(program);
  } catch (error) {
    if (String(error?.message ?? '').startsWith('PROGRAM_')) throw error;
  }
  const inherited = Array.isArray(options.inherited) ? options.inherited : [];
  for (let index = 0; index < inherited.length; index += 1) {
    const expected = program.steps[index]?.id;
    const actual = inherited[index]?.id;
    if (!expected || expected !== actual) {
      throw new Error(`RESUME_MISMATCH:第 ${index + 1} 步对不上——旧运行是 ${actual ?? '(无)'}，这份程序是 ${expected ?? '(无)'}`);
    }
  }
  const resumedFrom = typeof options.resumedFrom === 'string' ? options.resumedFrom : null;
  const { runId, dir } = await withAllocLock(allocateRun);

  const inputDir = path.join(dir, 'input');
  const stagingDir = path.join(dir, 'staging');
  const logsDir = path.join(dir, 'logs');
  const outputDir = path.join(dataRoot(), 'output', runId);
  await fs.mkdir(inputDir, { recursive: true });
  await fs.mkdir(stagingDir, { recursive: true });
  await fs.mkdir(logsDir, { recursive: true });
  await fs.mkdir(outputDir, { recursive: true });
  await fs.writeFile(path.join(inputDir, 'input.json'), JSON.stringify(input, null, 2), 'utf8');
  let archived;
  try {
    archived = JSON.stringify({ id: program.id, manifest: program.manifest ?? {}, steps: program.steps }, null, 2);
  } catch {
    archived = JSON.stringify({ id: program.id, unarchiveable: true }, null, 2);
  }
  await fs.writeFile(path.join(dir, 'program.json'), archived, 'utf8');

  const startedAt = nowIso();
  const programHash = safeProgramHash(program.steps);
  const readRoots = options.readRoots
    ?? String(getEnv('READ_ROOTS') ?? '').split(/[;,]/).map((item) => item.trim()).filter(Boolean);
  const stepTimeoutDefault = options.stepTimeoutMs
    ?? (Number(getEnv('STEP_TIMEOUT_MS')) || 0);
  const wsRootNow = currentWorkspaceRoot();
  const workshopRoot = wsRootNow ? path.resolve(wsRootNow) : null;
  const runTimeoutMs =
    options.timeoutMs ?? (Number(getEnv('RUN_TIMEOUT_MS')) > 0 ? Number(getEnv('RUN_TIMEOUT_MS')) : 0);

  // spec：父进程交给 worker 的全部上下文。只有调用方显式传了 config 才随它落盘，
  // 否则 worker 自己读配置文件（同一份环境变量），密钥不额外写盘。
  await fs.writeFile(
    path.join(logsDir, 'spec.json'),
    JSON.stringify(
      {
        // 身份字段也写进 spec：worker 只读 spec 就能开工，不必与父进程抢 run.json
        // （run.json 是 spawn 之后才写的，供别的进程判活；worker 不能依赖它的时序）
        runId,
        programId: program.id,
        programHash,
        startedAt,
        resumedFrom,
        steps: program.steps.map((step) => ({ id: step.id, capability: step.capability })),
        readRoots,
        stepTimeoutDefault,
        runTimeoutMs,
        workshopRoot,
        stepTimeoutMs: Number.isFinite(options.stepTimeoutMs) ? options.stepTimeoutMs : null,
        inherited,
        ...(options.config ? { config: options.config } : {}),
      },
      null,
      2,
    ),
    'utf8',
  );

  // detached + unref + stdio ignore：父进程（MCP/面板/CLI）退出、重启、断连都不影响这条 run。
  const child = spawn(process.execPath, [WORKER_ENTRY, dir], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, AGENT_TOOLKIT_WORKER: '1', MY_WORKSHOP_WORKER: '1' },
  });
  child.on('error', () => {});
  child.unref();

  // run.json 的 pid 是 worker 的，不是父进程的：另一个进程据此能判断这条 run 还活着。
  await fs.writeFile(
    path.join(dir, 'run.json'),
    JSON.stringify(
      {
        runId,
        programId: program.id,
        pid: child.pid ?? null,
        startedAt,
        programHash,
        workshopRoot,
        runTimeoutMs,
        resumedFrom,
        steps: program.steps.map((step) => ({ id: step.id, capability: step.capability })),
        exec: 'worker',
      },
      null,
      2,
    ),
    'utf8',
  );

  const done = watchRun(runId);
  return { runId, done };
}

/** 等一条别的进程在跑的 run：读盘退避（50ms→500ms），进程没了就补摘要，不让等待方空转。 */
async function watchRun(runId) {
  const startedMs = Date.now();
  let delay = 50;
  for (;;) {
    const summary = await summaryFromDisk(runId).catch(() => null);
    if (summary && summary.status !== 'running' && summary.status !== 'pending') return summary;
    if (Date.now() - startedMs > 1200) {
      const meta = await readJsonFile(path.join(runDirOf(runId), 'run.json'));
      const pid = Number(meta?.pid);
      if (meta && !(Number.isInteger(pid) && pid > 0 && isAlive(pid))) {
        await recoverRuns().catch(() => []);
        const settled = await summaryFromDisk(runId).catch(() => null);
        if (settled && settled.status !== 'running' && settled.status !== 'pending') return settled;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(500, Math.round(delay * 1.5));
  }
}

/** 等终止态：有 summary（或现拼的状态不是 running/pending）就回；超时回 null。 */
async function waitForTerminal(runId, ms) {
  const deadline = Date.now() + Math.max(0, ms);
  for (;;) {
    const summary = await summaryFromDisk(runId).catch(() => null);
    if (summary && summary.status !== 'running' && summary.status !== 'pending') return summary;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
}

/** 结束一个 run 的 worker 进程树（Windows 用 taskkill /T，别的平台直接 SIGKILL）。 */
/** 读一个 POSIX 进程的进程组 id：优先 /proc，其次 ps。读不到返回 null。 */
async function posixPgid(pid) {
  try {
    const text = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    // 格式：pid (comm) state ppid pgrp ...；comm 里可能有空格和括号，所以从最后一个 ')' 往后切
    const rest = text.slice(text.lastIndexOf(')') + 2).trim().split(/\s+/);
    const pgrp = Number(rest[2]);
    if (Number.isInteger(pgrp) && pgrp > 0) return pgrp;
  } catch { /* 不是 Linux 或进程已经没了 */ }
  try {
    const out = await new Promise((resolve) => {
      const child = spawn('ps', ['-o', 'pgid=', '-p', String(pid)], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      let text = '';
      child.stdout.on('data', (chunk) => { text += chunk; });
      child.on('error', () => resolve(''));
      child.on('close', () => resolve(text));
    });
    const pgrp = Number(String(out).trim());
    if (Number.isInteger(pgrp) && pgrp > 0) return pgrp;
  } catch { /* 命令不存在 */ }
  return null;
}

/**
 * 结束一条 run 的进程树。
 *   Windows：taskkill /T /F（连子孙一起）。
 *   POSIX：worker 是用 detached:true 起的（setsid），所以它自己是进程组组长，
 *          对它发 -pgid 就能带到它拉起的全部子孙。发之前先核对「它确实是组长」，
 *          否则宁可按单 pid 杀，也不要误杀别人所在的进程组。
 * 返回 { method, pid, pgid, groupVerified }，便于排查「到底杀了谁」。
 */
export async function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return { method: 'noop', pid };
  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => resolve());
      killer.on('close', () => resolve());
    });
    return { method: 'taskkill-tree', pid };
  }
  const pgid = await posixPgid(pid);
  if (pgid !== null && pgid === pid) {
    try {
      // 负号＝整个进程组。worker 是组长，组里只有它和它拉起的子孙，
      // 不会碰到别的 run（每条 run 一个 detached worker，各自一个组）。
      process.kill(-pid, 'SIGKILL');
      return { method: 'process-group', pid, pgid, groupVerified: true };
    } catch (error) {
      if (error?.code !== 'ESRCH') {
        console.warn(`[runner] 结束进程组失败（${pid}）：${error?.code ?? error}，退回单进程`);
      }
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
    return { method: 'pid', pid, pgid, groupVerified: false };
  } catch {
    return { method: 'already-gone', pid, pgid, groupVerified: false };
  }
}

/**
 * 运行中的状态快照：没有 summary.json 时用事件日志现拼一份。
 * 为什么要它：独立进程还没跑完时盘上只有事件，跨进程的 inspect / wait / status
 * 以前会当成 UNKNOWN_RUN 或干脆跳过这条 run。
 */
async function liveSummaryFromDisk(runId) {
  const dir = runDirOf(runId);
  const meta = await readJsonFile(path.join(dir, 'run.json'));
  const events = await readEventsOf(dir);
  if (!meta && events.length === 0) return null;
  const steps = (meta?.steps ?? []).map((step) => ({ id: step.id, capability: step.capability, status: 'pending' }));
  const byId = new Map(steps.map((step) => [step.id, step]));
  const progress = new Map();
  for (const event of events) {
    if (typeof event?.stepId !== 'string') continue;
    const step = byId.get(event.stepId);
    if (!step) continue;
    if (event.status === 'element_started') {
      const current = progress.get(step.id) ?? { total: event.total ?? 0, started: 0, running: 0, done: 0, succeeded: 0, failed: 0 };
      current.total = event.total ?? current.total;
      current.started += 1;
      current.running += 1;
      progress.set(step.id, current);
      step.mapped = true;
      step.progress = current;
      if (step.status === 'pending') step.status = 'running';
      continue;
    }
    if (event.status === 'element_succeeded' || event.status === 'element_failed') {
      const current = progress.get(step.id) ?? { total: event.total ?? 0, started: 0, running: 0, done: 0, succeeded: 0, failed: 0 };
      current.running = Math.max(0, current.running - 1);
      current.done += 1;
      if (event.status === 'element_succeeded') current.succeeded += 1;
      else current.failed += 1;
      progress.set(step.id, current);
      step.mapped = true;
      step.progress = current;
      continue;
    }
    if (event.status === 'running' || event.status === 'retrying') {
      step.status = 'running';
      continue;
    }
    if (event.status === 'succeeded' || event.status === 'failed' || event.status === 'cancelled' || event.status === 'skipped') {
      step.status = event.status;
      if (event.durationMs !== undefined) step.durationMs = event.durationMs;
      if (event.attempts !== undefined) step.attempts = event.attempts;
      if (event.attempt !== undefined) step.attempts = event.attempt;
      if (event.error) {
        step.error = event.error;
        step.errorCode = event.errorCode ?? errorCodeOf(event.error);
      }
    }
  }
  return {
    runId,
    programId: meta?.programId ?? null,
    programHash: meta?.programHash ?? null,
    workshopRoot: meta?.workshopRoot ?? null,
    status: 'running',
    startedAt: meta?.startedAt ?? events[0]?.at ?? nowIso(),
    endedAt: null,
    live: true,
    pid: meta?.pid ?? null,
    steps,
  };
}

/**
 * worker 进程的入口函数：从 run 目录把上下文全部读回来，接着跑完并写 summary。
 * 父进程只负责建目录与 spawn，工作流本体在这里执行。
 */
export async function executeRunDir(runDir) {
  const logsDir = path.join(runDir, 'logs');
  const spec = (await readJsonFile(path.join(logsDir, 'spec.json'))) ?? {};
  const meta = await readJsonFile(path.join(runDir, 'run.json'));
  const program = await readJsonFile(path.join(runDir, 'program.json'));
  const input = (await readJsonFile(path.join(runDir, 'input', 'input.json'))) ?? {};
  // 身份一律以 spec 为准（spec 在 spawn 之前就写好了），run.json 只是兼容旧目录的备份来源
  const info = {
    runId: spec.runId ?? meta?.runId ?? path.basename(runDir),
    programId: spec.programId ?? meta?.programId ?? null,
    programHash: spec.programHash ?? meta?.programHash ?? null,
    startedAt: spec.startedAt ?? meta?.startedAt ?? nowIso(),
    workshopRoot: spec.workshopRoot ?? meta?.workshopRoot ?? null,
    runTimeoutMs: Number(spec.runTimeoutMs ?? meta?.runTimeoutMs) || 0,
    resumedFrom: spec.resumedFrom ?? meta?.resumedFrom ?? null,
    steps: Array.isArray(spec.steps) ? spec.steps : (Array.isArray(meta?.steps) ? meta.steps : null),
  };
  if (!info.steps || !program || !Array.isArray(program.steps)) {
    // 为什么失败要写清楚：以前不管是 spec 没写成、program.json 归档不了，还是目录被删，
    // 一律报 WORKER_SPEC_MISSING，调用方只能看到同一句话，查不出真因。
    const why = !program
      ? 'program.json 读不到'
      : (program.unarchiveable === true
        ? 'program.json 归档时不可序列化（steps 里有 getter / Proxy 之类）'
        : (!info.steps ? 'spec.json 里没有步骤名册' : 'program.json 里没有 steps'));
    const summary = {
      runId: info.runId,
      ...(info.programId ? { programId: info.programId } : {}),
      status: 'failed',
      crash: `WORKER_SPEC_MISSING:${why}`,
      startedAt: info.startedAt,
      endedAt: nowIso(),
      steps: [],
    };
    await writeFileAtomic(path.join(logsDir, 'summary.json'), JSON.stringify(summary, null, 2));
    return summary;
  }

  const config = spec.config ?? loadConfig();
  const record = {
    runId: info.runId,
    programId: info.programId,
    programHash: info.programHash,
    workshopRoot: info.workshopRoot,
    resumedFrom: info.resumedFrom,
    dir: runDir,
    inputDir: path.join(runDir, 'input'),
    stagingDir: path.join(runDir, 'staging'),
    outputDir: path.join(dataRoot(), 'output', info.runId),
    logsDir,
    status: 'pending',
    startedAt: info.startedAt,
    endedAt: null,
    timedOut: false,
    runTimeoutMs: info.runTimeoutMs,
    config,
    model: typeof config?.llm?.model === 'string' ? config.llm.model : null,
    readRoots: Array.isArray(spec.readRoots) ? spec.readRoots : [],
    stepTimeoutDefault: Number(spec.stepTimeoutDefault) || 0,
    steps: info.steps.map((step) => ({ id: step.id, capability: step.capability, status: 'pending' })),
    controller: new AbortController(),
    events: new EventLog(path.join(logsDir, 'events.jsonl')),
    pid: process.pid,
  };
  runs.set(runKeyOf(info.runId), record);

  const onSignal = () => record.controller.abort();
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  let timerId;
  if (record.runTimeoutMs > 0) {
    timerId = setTimeout(() => {
      record.timedOut = true;
      record.controller.abort();
    }, record.runTimeoutMs);
    timerId.unref?.();
  }
  try {
    return await execute(record, program, input, {
      stepTimeoutMs: Number.isFinite(spec.stepTimeoutMs) ? spec.stepTimeoutMs : undefined,
      inherited: Array.isArray(spec.inherited) ? spec.inherited : [],
    });
  } finally {
    clearTimeout(timerId);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
  }
}

// 仅测试用：导出内部写盘函数（断言「失败不留 .tmp」「并发临时名不撞」这类不变量）。
// 生产代码不引用。
export const __test = { writeFileAtomic };
