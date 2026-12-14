#!/usr/bin/env node
// my-workshop 的 MCP 服务（stdio，换行分帧 JSON-RPC）。
// 暴露程序级动词：list / run_program / run_inline / inspect / result / cancel / recover。
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 与 CLI 同样的隔离约定：一个车间＝一个进程。
//   node src/mcp.mjs --workshop <车间目录>
// 先把车间定进环境变量，再动态加载 service——程序根与数据根是模块加载时读的，
// 静态 import 会读在解析参数之前，车间就绑不上。
function takeWorkshop(argv) {
  const at = argv.indexOf('--workshop');
  if (at < 0) return null;
  const value = argv[at + 1];
  if (!value) throw new Error('--workshop 后面要跟一个目录');
  return path.resolve(value);
}

const workshopRoot = takeWorkshop(process.argv.slice(2));
if (workshopRoot !== null) {
  process.env.MY_WORKSHOP_WORKSHOP_DIR = workshopRoot;
  process.env.MY_WORKSHOP_DATA_DIR = path.join(workshopRoot, '.my-workshop');
  process.env.MY_WORKSHOP_PROGRAMS_DIR = path.join(workshopRoot, 'programs');
}

const service = await import('./core/service.mjs');
// 错误码 → 人话：与 summary.failure 共用一张表（2026-12-13 统一）
const { hintFor } = await import('./core/hints.mjs');

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function withHints(result) {
  if (!result || !Array.isArray(result.steps)) return result;
  for (const step of result.steps) {
    if (!step.error) continue;
    const code = String(step.error).split(':')[0];
    const hint = hintFor(code);
    if (hint) step.errorHint = hint;
  }
  return result;
}

// 单步的完整形状：以前 run_inline 只写 { type: 'array' }，模型只能猜字段名。
const STEP_SCHEMA = {
  type: 'object',
  required: ['id', 'capability'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: '步骤 id：字母、数字、下划线、中划线、点、汉字，1–64 字（会进日志文件名，不能带路径分隔符）' },
    capability: { type: 'string', description: '函数或内置动作的 id，以 list 为准' },
    input: { type: 'object', description: '这一步的输入；引用写 $input.x 或 $steps.<更早步骤 id>.output.<字段>' },
    map: { type: 'string', description: '可选：对数组引用逐元素执行（commit 能力不允许）' },
    concurrency: { type: 'integer', minimum: 1, maximum: 32, description: '可选：map 的并发度，默认 4' },
  },
};

// 单次同步等待上限 60 秒：Pi 的 MCP 请求默认 60 秒超时，等更久没有意义，应该改成拿 runId 再 inspect。
const MAX_WAIT_MS = 60_000;

const TOOLS = [
  {
    name: 'list',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    description: '车间清单：函数（会调模型的工人）与内置动作（执行器的读写/编码等）。默认只给摘要（要什么、给什么）；要完整 schema 用 list {id} 或 list {detail:"full"}。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '只看这一个函数/动作的完整签名' },
        detail: { type: 'string', enum: ['summary', 'full'], description: 'summary（默认）只给摘要，full 给全部 schema' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'validate_program',
    description: '编译期检查一条工序：格式、实例展开、能力是否存在、引用与类型、map 是否合法、副作用与最终输出字段。不执行任何能力、不调模型、不建 run。',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        programId: { type: 'string', description: '已加载的工序 id' },
        id: { type: 'string', description: '内联工序的 id（可选）' },
        steps: { type: 'array', minItems: 1, items: STEP_SCHEMA, description: '内联工序的步骤；给了 programId 就不用给' },
      },
    },
  },
  {
    name: 'acceptance',
    description: '验收模板：不给 type 就列五类模板（代码、文献、数据、文档、图像）；给了 type 与 subject 就返回可直接接在成品之后的 verify-data + judge 步骤。只拼步骤，不执行。',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        type: { type: 'string', enum: ['code', 'literature', 'data', 'document', 'image'] },
        subject: { type: 'string', description: '成品字段引用，例如 $steps.draft.output.text' },
        reference: { type: 'string', description: '可选：原文引用，交给 judge 对照' },
        field: { type: 'string', enum: ['text', 'base64'], description: '机械校验用哪个字段，默认 text；图片类可用 base64' },
      },
    },
  },
  {
    name: 'run_program',
    description: '按程序 id 启动一次运行；默认等最多 30 秒把回执一起带回（上限 60 秒）。',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['programId'],
      additionalProperties: false,
      properties: {
        programId: { type: 'string' },
        input: { type: 'object', description: '程序输入；要哪些字段先用 validate_program 看' },
        waitMs: { type: 'number', description: '启动后最多等多久（毫秒）再返回，默认 30000，上限 60000；等到了就直接回这份运行的回执，省掉 inspect 轮询' },
      },
    },
  },
  {
    name: 'run_inline',
    description: '运行时提交一条内联程序（steps）。默认会等最多 30 秒，跑完就回执；没跑完才需要再 inspect。',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['steps'],
      additionalProperties: false,
      properties: {
        id: { type: 'string' },
        steps: { type: 'array', minItems: 1, items: STEP_SCHEMA },
        input: { type: 'object' },
        waitMs: { type: 'number', description: '启动后最多等多久（毫秒）再返回，默认 30000，上限 60000；等到了就直接回这份运行的回执，省掉 inspect 轮询' },
      },
    },
  },
  {
    name: 'wait',
    description: '等一次运行结束：本进程内的 run 走完成通知，别的进程按退避读盘，不产生高频轮询。超时返回 timedOut=true 和当前进度，可再等一次；不要用 inspect 空转。',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['runId'],
      additionalProperties: false,
      properties: {
        runId: { type: 'string' },
        timeoutMs: { type: 'number', description: '最多等多久（毫秒），默认 30000，上限 60000；0 表示立刻回当前状态。等超时或连接被中断都不影响底层任务继续跑' },
      },
    },
  },
  {
    name: 'resume',
    description: '续跑一次失败的运行：已成功的步骤原样继承（不重新调模型），从第一个没成功的步骤接着跑。patch 可以改那一步的输入。返回新的 runId。',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['runId'],
      additionalProperties: false,
      properties: {
        runId: { type: 'string', description: '失败/取消的那次运行' },
        patch: { type: 'object', description: '按步骤 id 改输入，例如 {"draft":{"maxChars":800}}；只影响续跑这次' },
        waitMs: { type: 'number', description: '启动后最多等多久（毫秒），默认 30000，上限 60000' },
      },
    },
  },
  {
    name: 'status',
    description: '车间总览：最近若干次运行的状态与步骤，用来掌握车间在干什么。',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: '最多返回几条，默认 20' } },
      additionalProperties: false,
    },
  },
  {
    name: 'compare',
    description: '并列对比两次运行：逐步状态、耗时、重试、错误与可读输出（各截 2000 字）。只摆事实，不判断谁更好。',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', required: ['runA', 'runB'], additionalProperties: false,
      properties: { runA: { type: 'string' }, runB: { type: 'string' } },
    },
  },
  {
    name: 'stats',
    description: '车间表现：最近 N 天按能力、模型与按天的运行数、成功率、平均耗时、重试次数、token 与常见错误码。只读摘要，不重跑任何东西。',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { days: { type: 'number', description: '最近几天，默认 7' } },
    },
  },
  {
    name: 'inspect',
    description: '查看一次运行的状态与步骤摘要（默认只给状态、耗时、错误和输出大小，不搬大输出）。',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['runId'],
      additionalProperties: false,
      properties: {
        runId: { type: 'string' },
        verbose: { type: 'boolean', description: 'true 时连每步的完整 output 一起返回；默认只给摘要' },
      },
    },
  },
  {
    name: 'result',
    description: '取一次运行的结果：默认最后一步；给 stepId 就只取那一步（不必把全部大输出搬回来）。',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['runId'],
      additionalProperties: false,
      properties: {
        runId: { type: 'string' },
        stepId: { type: 'string', description: '可选：只要这一步的输出' },
      },
    },
  },
  {
    name: 'cancel',
    description: '请求取消一次运行。默认只写持久化取消标记、等它合作停下；返回 cancelRequested=true 只表示请求已发出。status=cancelling 表示还没停下，要确认到底停没停看 inspect 的 status=cancelled。kill=true 只结束「这一条 run 自己的 worker 进程树」，不会动共享的 MCP / 面板进程。',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['runId'],
      additionalProperties: false,
      properties: {
        runId: { type: 'string' },
        kill: { type: 'boolean', description: '默认 false。true 时若合作取消没等到，就结束这条 run 专属的 worker 进程树' },
      },
    },
  },
  {
    name: 'recover',
    description: '补遗留运行的摘要（进程已经不在、又没留下摘要的 run）。',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value });
}

function error(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function textResult(value) {
  const text = JSON.stringify(value, null, 2);
  // 文本通道保留（老客户端只认它）；同时给一份结构化结果，能读 structuredContent 的客户端不用再解析字符串。
  const structured = value && typeof value === 'object' ? value : null;
  return { content: [{ type: 'text', text }], ...(structured ? { structuredContent: structured } : {}) };
}

/** 错误也走同一形状：code / message / retryable / hint，模型不用从一串字符串里猜。 */
function structuredError(cause) {
  const message = String(cause?.message ?? cause);
  const code = (message.split(':')[0] ?? '').trim() || 'ERROR';
  const hint = hintFor(code);
  return {
    ok: false,
    error: {
      code,
      message,
      retryable: cause?.retryable === true,
      ...(hint ? { hint } : {}),
    },
  };
}

async function callTool(name, args = {}) {
  if (name === 'acceptance') {
    if (typeof args.type !== 'string' || args.type === '') return { templates: await service.acceptanceTemplates() };
    return service.buildAcceptance({ type: args.type, subjectRef: args.subject, referenceRef: args.reference ?? '', field: args.field === 'base64' ? 'base64' : 'text' });
  }
  if (name === 'validate_program') {
    if (typeof args.programId === 'string' && args.programId !== '') return service.validateProgram(args.programId);
    if (!Array.isArray(args.steps)) throw new Error('VALIDATE_NEEDS_PROGRAM:给 programId，或给完整的 steps 数组');
    return service.validateProgram({ ...(typeof args.id === 'string' && args.id !== '' ? { id: args.id } : {}), steps: args.steps });
  }
  if (name === 'list') {
    if (typeof args?.id === 'string' && args.id !== '') {
      // 先当程序查（看别人怎么写的），再当函数/动作查；两边都不是才报错
      try {
        if (service.listPrograms().includes(args.id)) return service.describeProgramOne(args.id);
      } catch {}
      try {
        return service.describeOne(args.id);
      } catch {
        throw new Error(`UNKNOWN:${args.id}（名字以 list 摘要里的 id 为准；程序和函数都能查）`);
      }
    }
    const detail = args?.detail === 'full' ? 'full' : 'summary';
    return {
      workshop: process.env.MY_WORKSHOP_WORKSHOP_DIR ?? null,
      programs: service.describePrograms(),
      ...service.describeAll(detail),
      ...(detail === 'summary'
        ? {
            hint: '要某个的完整签名：list {"id":"extract"}；要看别人写的工序：list {"id":"<程序id>"}；要全部：list {"detail":"full"}',
            template: {
              note: '最小可用工序：读文件 → 机械校验。每步的字段是 {id, capability, input}，不是 action。',
              program: {
                id: 'demo',
                steps: [
                  { id: 'read', capability: 'read-file', input: { path: '<文件路径>' } },
                  { id: 'check', capability: 'verify-data', input: { base64: '$steps.read.output.base64', expect: { minChars: 1 } } },
                ],
              },
            },
          }
        : {}),
    };
  }
  if (name === 'run_program' || name === 'run_inline') {
    // 步骤里的 use 由核心（registry 的 normalizeProgram）展开，这里不再复制一份逻辑
    const program = name === 'run_program' ? args.programId : { steps: args.steps };
    if (name === 'run_inline' && args.id) program.id = args.id;
    const { runId, done } = await service.startRun(program, args.input ?? {});
    done.catch(() => {});

    // 默认给一个 30 秒的等待窗口：多数工序在这之内跑完，委员就不用反复 inspect。
    // 以前默认 0（立刻返回 runId），实测委员平均每次 run 要轮询 2.4 次 inspect。
    // 上限放到 360 秒：animate / draw 这种单步模型调用实测能到 320 秒。
    const waitMs = Number.isFinite(args.waitMs) ? Math.min(MAX_WAIT_MS, Math.max(0, args.waitMs)) : 30_000;
    if (waitMs === 0) return { runId, status: 'running' };

    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), waitMs); });
    const outcome = await Promise.race([done.then(() => 'done').catch(() => 'done'), timeout]);
    clearTimeout(timer);
    if (outcome === 'timeout') return { runId, status: 'running', waitedMs: waitMs };
    return withHints(await service.inspectRun(runId));
  }
  if (name === 'resume') {
    const { runId, done } = await service.resumeRun(args.runId, args.patch ? { patch: args.patch } : {});
    done.catch(() => {});
    const waitMs = Number.isFinite(args.waitMs) ? Math.min(MAX_WAIT_MS, Math.max(0, args.waitMs)) : 30_000;
    if (waitMs === 0) return { runId, status: 'running' };
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), waitMs); });
    const outcome = await Promise.race([done.then(() => 'done').catch(() => 'done'), timeout]);
    clearTimeout(timer);
    if (outcome === 'timeout') return { runId, status: 'running', waitedMs: waitMs };
    return withHints(await service.inspectRun(runId));
  }
  if (name === 'wait') return service.waitRun(args.runId, { timeoutMs: args.timeoutMs });
  if (name === 'compare') return service.compareRuns(args.runA, args.runB);
  if (name === 'stats') return service.stats({ days: args.days });
  if (name === 'status') return service.listRuns(args.limit ?? 20);
  if (name === 'inspect') return withHints(await service.inspectRun(args.runId, { verbose: args.verbose === true }));
  if (name === 'result') return service.getResult(args.runId, typeof args.stepId === 'string' && args.stepId !== '' ? { stepId: args.stepId } : {});
  if (name === 'cancel') return service.cancelRun(args.runId, args.kill === true ? { kill: true } : {});
  if (name === 'recover') return { recovered: await service.recoverRuns() };
  throw new Error(`UNKNOWN_TOOL:${name}`);
}

// 任务身份：runId 只在某个工作区的数据根下有意义，两个工作区完全可能撞出同一个 runId。
// 所以每条带 runId 的回执都带上工作区根，委员据此建任务卡、生成正确的面板链接。
function withIdentity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const workshop = process.env.MY_WORKSHOP_WORKSHOP_DIR ?? null;
  const runId = typeof value.runId === 'string'
    ? value.runId
    : (typeof value.summary?.runId === 'string' ? value.summary.runId : null);
  if (runId === null) return value;
  return {
    ...value,
    runId,
    workshop,
    ...(value.summary && typeof value.summary === 'object' ? { summary: { ...value.summary, workshop } } : {}),
  };
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  // JSON-RPC 通知没有 id：按协议不许回包（以前会把 undefined 当 id 送回一条错误响应）
  if (id === undefined || id === null) return;
  if (method === undefined) return;

  try {
    if (method === 'initialize') {
      const SUPPORTED = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
      const asked = params?.protocolVersion;
      result(id, {
        protocolVersion: SUPPORTED.has(asked) ? asked : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'my-workshop', version: '0.1.0' },
      });
      return;
    }
    if (method === 'ping') {
      result(id, {});
      return;
    }
    if (method === 'tools/list') {
      result(id, { tools: TOOLS });
      return;
    }
    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments ?? {};
      try {
        const value = withIdentity(await callTool(name, args));
        result(id, textResult(value));
      } catch (cause) {
        const payload = structuredError(cause);
        result(id, {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
          isError: true,
        });
      }
      return;
    }
    if (method === 'shutdown') {
      result(id, null);
      process.exit(0);
    }
    error(id, -32601, `METHOD_NOT_FOUND:${method}`);
  } catch (cause) {
    error(id, -32603, String(cause?.message ?? cause));
  }
});
