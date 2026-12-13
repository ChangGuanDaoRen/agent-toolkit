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

const TOOLS = [
  {
    name: 'list',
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
    name: 'run_program',
    description: '按程序 id 启动一次运行；默认等最多 30 秒把回执一起带回。',
    inputSchema: {
      type: 'object',
      required: ['programId'],
      additionalProperties: false,
      properties: {
        programId: { type: 'string' },
        input: { type: 'object' },
        waitMs: { type: 'number', description: '启动后最多等多久（毫秒）再返回，默认 30000，上限 360000；等到了就直接回这份运行的回执，省掉 inspect 轮询' },
      },
    },
  },
  {
    name: 'run_inline',
    description: '运行时提交一条内联程序（steps）。默认会等最多 30 秒，跑完就回执；没跑完才需要再 inspect。',
    inputSchema: {
      type: 'object',
      required: ['steps'],
      additionalProperties: false,
      properties: {
        id: { type: 'string' },
        steps: { type: 'array' },
        input: { type: 'object' },
        waitMs: { type: 'number', description: '启动后最多等多久（毫秒）再返回，默认 30000，上限 360000；等到了就直接回这份运行的回执，省掉 inspect 轮询' },
      },
    },
  },
  {
    name: 'resume',
    description: '续跑一次失败的运行：已成功的步骤原样继承（不重新调模型），从第一个没成功的步骤接着跑。patch 可以改那一步的输入。返回新的 runId。',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      additionalProperties: false,
      properties: {
        runId: { type: 'string', description: '失败/取消的那次运行' },
        patch: { type: 'object', description: '按步骤 id 改输入，例如 {"draft":{"maxChars":800}}；只影响续跑这次' },
        waitMs: { type: 'number', description: '启动后最多等多久（毫秒），默认 30000，上限 360000' },
      },
    },
  },
  {
    name: 'status',
    description: '车间总览：最近若干次运行的状态与步骤，用来掌握车间在干什么。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: '最多返回几条，默认 20' } },
      additionalProperties: false,
    },
  },
  {
    name: 'inspect',
    description: '查看一次运行的状态与步骤摘要（默认只给状态、耗时、错误和输出大小，不搬大输出）。',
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
    description: '取一次运行最后一步的结果。',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      additionalProperties: false,
      properties: { runId: { type: 'string' } },
    },
  },
  {
    name: 'cancel',
    description: '取消一次运行（跨进程可用）。',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      additionalProperties: false,
      properties: { runId: { type: 'string' } },
    },
  },
  {
    name: 'recover',
    description: '补遗留运行的摘要。',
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
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

async function callTool(name, args = {}) {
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
    const waitMs = Number.isFinite(args.waitMs) ? Math.min(360_000, Math.max(0, args.waitMs)) : 30_000;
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
    const waitMs = Number.isFinite(args.waitMs) ? Math.min(360_000, Math.max(0, args.waitMs)) : 30_000;
    if (waitMs === 0) return { runId, status: 'running' };
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), waitMs); });
    const outcome = await Promise.race([done.then(() => 'done').catch(() => 'done'), timeout]);
    clearTimeout(timer);
    if (outcome === 'timeout') return { runId, status: 'running', waitedMs: waitMs };
    return withHints(await service.inspectRun(runId));
  }
  if (name === 'status') return service.listRuns(args.limit ?? 20);
  if (name === 'inspect') return withHints(await service.inspectRun(args.runId, { verbose: args.verbose === true }));
  if (name === 'result') return service.getResult(args.runId);
  if (name === 'cancel') return service.cancelRun(args.runId);
  if (name === 'recover') return { recovered: await service.recoverRuns() };
  throw new Error(`UNKNOWN_TOOL:${name}`);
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
  if (method === undefined) return; // notification

  try {
    if (method === 'initialize') {
      result(id, {
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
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
        const value = await callTool(name, args);
        result(id, textResult(value));
      } catch (cause) {
        result(id, { content: [{ type: 'text', text: String(cause?.message ?? cause) }], isError: true });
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
