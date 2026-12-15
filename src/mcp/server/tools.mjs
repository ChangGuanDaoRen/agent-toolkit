// MCP Server 工具清单与调用逻辑（官方 SDK 之上只放协议无关的实现）。
// 旧工具名（list / validate_program / run_program / run_inline / wait / resume / status / inspect /
// result / cancel / recover / compare / stats / acceptance）全部保留；
// 新增统一能力工具（capability_list / capability_get / capability_invoke）与 workflow_* 别名。
import { hintFor } from '../../core/hints.mjs';

const MAX_WAIT_MS = 60_000;

const STEP_SCHEMA = {
  type: 'object',
  required: ['id', 'capability'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: '步骤 id：字母、数字、下划线、中划线、点、汉字，1–64 字（不能带路径分隔符）' },
    capability: { type: 'string', description: 'Capability ID（规范 ID 或旧 ID 别名都可以，以 capability_list 为准）' },
    input: { type: 'object', description: '这一步的输入；引用写 $input.x 或 $steps.<更早步骤 id>.output.<字段>' },
    map: { type: 'string', description: '可选：对数组引用逐元素执行（commit/organize 能力不允许）' },
    concurrency: { type: 'integer', minimum: 1, maximum: 32, description: '可选：map 的并发度，默认 4' },
  },
};

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
const WRITE_SIDE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const LEGACY_TOOLS = [
  {
    name: 'list',
    annotations: READ_ONLY,
    description: '工具清单：统一 Capability（capabilities，规范 ID）与兼容视图 functions / builtins。默认只给摘要（要什么、给什么）；完整 schema 用 list {id} 或 list {detail:"full"}。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '只看这一个 Capability 或 Workflow 的完整签名' },
        detail: { type: 'string', enum: ['summary', 'full'], description: 'summary（默认）只给摘要，full 给全部 schema' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'capability_list',
    annotations: READ_ONLY,
    description: '列出统一 Capability Registry：支持 native / llm / mcp 三种 provider。默认只列 exposure=direct 的；includeWorkflow=true 时连 workflow 级（数据交接语法）一起列。',
    inputSchema: {
      type: 'object',
      properties: {
        detail: { type: 'string', enum: ['summary', 'full'], description: '默认 summary；full 带完整 input/output schema' },
        provider: { type: 'string', enum: ['native', 'llm', 'mcp'], description: '可选：只列某一类 provider' },
        includeWorkflow: { type: 'boolean', description: 'true 时包含 exposure=workflow 的能力（默认 false）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'capability_get',
    annotations: READ_ONLY,
    description: '查一个 Capability 的完整合同：provider / effects / writeScope / idempotency / approval / exposure / inputSchema / outputSchema。旧 ID 也能查（按别名解析到规范 ID）。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      additionalProperties: false,
      properties: { id: { type: 'string', description: 'Capability ID（规范 ID 或旧别名）' } },
    },
  },
  {
    name: 'capability_invoke',
    annotations: WRITE_SIDE,
    description: '直接调用一个 exposure=direct 的 Capability（不需要先建 Workflow）：走统一 invoke（Exposure/Approval 策略 → 输入校验 → provider 分派 → 输出校验 → 归一化结果）。approval 非 none 的能力需要可信运行环境的审批来源；模型参数不能自批准（没有 approved 参数），无审批来源时返回 APPROVAL_REQUIRED。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Capability ID（规范 ID 或旧别名）' },
        input: { type: 'object', description: '按 capability_get 的 inputSchema 给参数' },
      },
    },
  },
  {
    name: 'validate_program',
    description: '编译期检查一条 Workflow：格式、实例展开、能力是否存在、引用与类型、map 是否合法、副作用与最终输出字段。不执行任何能力、不调模型、不建 run。',
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        programId: { type: 'string', description: '已加载的 Workflow id' },
        id: { type: 'string', description: '内联 Workflow 的 id（可选）' },
        steps: { type: 'array', minItems: 1, items: STEP_SCHEMA, description: '内联 Workflow 的步骤；给了 programId 就不用给' },
      },
    },
  },
  {
    name: 'acceptance',
    description: '验收模板：不给 type 就列五类模板（代码、文献、数据、文档、图像）；给了 type 与 subject 就返回可直接接在成品之后的 data.verify + generation.judge 步骤。只拼步骤，不执行。',
    annotations: READ_ONLY,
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
    description: '按 Workflow id 启动一次运行；默认等最多 30 秒把回执一起带回（上限 60 秒）。',
    annotations: WRITE_SIDE,
    inputSchema: {
      type: 'object',
      required: ['programId'],
      additionalProperties: false,
      properties: {
        programId: { type: 'string' },
        input: { type: 'object', description: 'Workflow 输入；要哪些字段先用 validate_program / workflow_validate 看' },
        waitMs: { type: 'number', description: '启动后最多等多久（毫秒）再返回，默认 30000，上限 60000' },
      },
    },
  },
  {
    name: 'run_inline',
    description: '运行时提交一条内联 Workflow（steps）。默认会等最多 30 秒，跑完就回执；没跑完才需要再 inspect。',
    annotations: WRITE_SIDE,
    inputSchema: {
      type: 'object',
      required: ['steps'],
      additionalProperties: false,
      properties: {
        id: { type: 'string' },
        steps: { type: 'array', minItems: 1, items: STEP_SCHEMA },
        input: { type: 'object' },
        waitMs: { type: 'number', description: '启动后最多等多久（毫秒）再返回，默认 30000，上限 60000' },
      },
    },
  },
  {
    name: 'wait',
    description: '等一次运行结束：本进程内的 run 走完成通知，别的进程按退避读盘。超时返回 timedOut=true 和当前进度，可再等一次。',
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      required: ['runId'],
      additionalProperties: false,
      properties: {
        runId: { type: 'string' },
        timeoutMs: { type: 'number', description: '最多等多久（毫秒），默认 30000，上限 60000；0 表示立刻回当前状态。等超时不影响底层任务继续跑' },
      },
    },
  },
  {
    name: 'resume',
    description: '续跑一次失败的运行：已成功的步骤原样继承（不重新调模型），从第一个没成功的步骤接着跑。patch 可以改那一步的输入。返回新的 runId。',
    annotations: WRITE_SIDE,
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
    description: '工作区总览：最近若干次运行的状态与步骤。',
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: '最多返回几条，默认 20' } },
      additionalProperties: false,
    },
  },
  {
    name: 'compare',
    description: '并列对比两次运行：逐步状态、耗时、重试、错误与可读输出（各截 2000 字）。只摆事实，不判断谁更好。',
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object', required: ['runA', 'runB'], additionalProperties: false,
      properties: { runA: { type: 'string' }, runB: { type: 'string' } },
    },
  },
  {
    name: 'stats',
    description: '运行统计：最近 N 天按能力、模型与按天的运行数、成功率、平均耗时、重试次数、token 与常见错误码。只读摘要。',
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { days: { type: 'number', description: '最近几天，默认 7' } },
    },
  },
  {
    name: 'inspect',
    description: '查看一次运行的状态与步骤摘要（默认只给状态、耗时、错误和输出大小，不搬大输出）。',
    annotations: READ_ONLY,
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
    annotations: READ_ONLY,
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
    description: '请求取消一次运行。默认只写持久化取消标记、等它合作停下；kill=true 只结束这条 run 自己的 worker 进程树。',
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

// workflow_* 新命名（与旧名一一对应；同一套实现）
const WORKFLOW_ALIASES = {
  workflow_list: 'workflow_list',
  workflow_validate: 'validate_program',
  workflow_run: 'run_program',
  workflow_run_inline: 'run_inline',
  workflow_wait: 'wait',
  workflow_resume: 'resume',
  workflow_status: 'status',
  workflow_inspect: 'inspect',
  workflow_result: 'result',
  workflow_cancel: 'cancel',
  workflow_recover: 'recover',
  workflow_compare: 'compare',
  workflow_stats: 'stats',
};

function pickInputSchema(tool) {
  return tool.inputSchema;
}

const WORKFLOW_TOOLS = Object.keys(WORKFLOW_ALIASES)
  .filter((newName) => newName !== 'workflow_list')
  .map((newName) => {
    const baseName = WORKFLOW_ALIASES[newName];
    const base = LEGACY_TOOLS.find((t) => t.name === baseName);
    if (!base) return null;
    return {
      name: newName,
      annotations: base.annotations,
      description: `[Workflow] ${base.description}`,
      inputSchema: pickInputSchema(base),
    };
  })
  .filter(Boolean);

const WORKFLOW_LIST_TOOL = {
  name: 'workflow_list',
  annotations: READ_ONLY,
  description: '列出当前工作区已加载的 Workflow（id / 标题 / 步数）。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

export const TOOLS = [...LEGACY_TOOLS, WORKFLOW_LIST_TOOL, ...WORKFLOW_TOOLS];

function textResult(value) {
  const text = JSON.stringify(value, null, 2);
  const structured = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  return { content: [{ type: 'text', text }], ...(structured ? { structuredContent: structured } : {}) };
}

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

function withIdentity(value, service) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const workshop = service.workshopRoot?.() ?? null;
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

async function waitForDone(done, waitMs) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), waitMs); });
  const outcome = await Promise.race([done.then(() => 'done').catch(() => 'done'), timeout]);
  clearTimeout(timer);
  return outcome;
}

/**
 * 工具调用主入口：service 由调用方注入（便于测试替换），不依赖进程全局的 mcp 模块状态。
 */
export async function callTool(service, name, args = {}) {
  const a = args ?? {};

  if (name === 'acceptance') {
    if (typeof a.type !== 'string' || a.type === '') return { templates: await service.acceptanceTemplates() };
    return service.buildAcceptance({ type: a.type, subjectRef: a.subject, referenceRef: a.reference ?? '', field: a.field === 'base64' ? 'base64' : 'text' });
  }

  if (name === 'validate_program' || name === 'workflow_validate') {
    if (typeof a.programId === 'string' && a.programId !== '') return service.validateProgram(a.programId);
    if (!Array.isArray(a.steps)) throw new Error('VALIDATE_NEEDS_PROGRAM:给 programId，或给完整的 steps 数组');
    return service.validateProgram({ ...(typeof a.id === 'string' && a.id !== '' ? { id: a.id } : {}), steps: a.steps });
  }

  if (name === 'list') {
    if (typeof a?.id === 'string' && a.id !== '') {
      try {
        if (service.listPrograms().includes(a.id)) return service.describeProgramOne(a.id);
      } catch { /* 继续按能力查 */ }
      try {
        return service.describeOne(a.id);
      } catch {
        throw new Error(`UNKNOWN:${a.id}（名字以 capability_list / list 摘要里的 id 为准；Workflow 和能力都能查）`);
      }
    }
    const detail = a?.detail === 'full' ? 'full' : 'summary';
    return {
      workshop: service.workshopRoot?.() ?? null,
      programs: service.describePrograms(),
      ...service.describeAll(detail),
      ...(detail === 'summary'
        ? {
            hint: '要某个的完整签名：capability_get {"id":"generation.extract"}；要看别人写的 Workflow：list {"id":"<workflow id>"}；要全部：list {"detail":"full"}',
            template: {
              note: '最小可用 Workflow：读文件 → 机械校验。每步的字段是 {id, capability, input}。',
              program: {
                id: 'demo',
                steps: [
                  { id: 'read', capability: 'filesystem.read_file', input: { path: '<文件路径>' } },
                  { id: 'check', capability: 'data.verify', input: { base64: '$steps.read.output.base64', expect: { minChars: 1 } } },
                ],
              },
            },
          }
        : {}),
    };
  }

  if (name === 'capability_list') {
    const detail = a.detail === 'full' ? 'full' : 'summary';
    const includeWorkflow = a.includeWorkflow === true;
    const all = service.describeAll(detail);
    const entries = (detail === 'full' ? service.describeContracts() : all.capabilities).filter((item) => {
      if (item.provider?.type === 'native' || item.provider?.type === 'llm' || item.provider?.type === 'mcp') {
        if (a.provider && item.provider.type !== a.provider) return false;
      } else if (a.provider) return false;
      const exposure = service.exposureOf(item.id);
      return includeWorkflow || exposure === 'direct';
    });
    const out = detail === 'full'
      ? entries.map((item) => service.describeOne(item.id, 'full'))
      : entries;
    return {
      count: out.length,
      includeWorkflow,
      ...(a.provider ? { provider: a.provider } : {}),
      capabilities: out,
      hint: includeWorkflow ? undefined : '这里只列 exposure=direct；数据交接类（text.* / data.json.* 等）在 Workflow 里照用，要列全加 includeWorkflow:true',
    };
  }

  if (name === 'capability_get') {
    if (typeof a.id !== 'string' || a.id === '') throw new Error('CAPABILITY_GET_NEEDS_ID');
    return service.describeOne(a.id, 'full');
  }

  if (name === 'capability_invoke') {
    if (typeof a.id !== 'string' || a.id === '') throw new Error('CAPABILITY_INVOKE_NEEDS_ID');
    // 直接调用：强制 exposure=direct；不注入任何审批 Provider（MCP 工具参数里没有、也不接受 approved），
    // 需要审批的能力在没有可信 Host 审批渠道时由策略层 fail closed（APPROVAL_REQUIRED）。
    const result = await service.invokeCapability(a.id, a.input ?? {}, {
      invokeMode: 'direct',
      validateInput: true,
      validateOutput: true,
    });
    return result;
  }

  if (name === 'workflow_list') {
    return {
      workshop: service.workshopRoot?.() ?? null,
      workflows: service.describePrograms(),
    };
  }

  if (name === 'run_program' || name === 'workflow_run' || name === 'run_inline' || name === 'workflow_run_inline') {
    const program = (name === 'run_program' || name === 'workflow_run') ? a.programId : { steps: a.steps };
    if ((name === 'run_program' || name === 'workflow_run') && (typeof program !== 'string' || program === '')) {
      throw new Error('RUN_NEEDS_PROGRAM_ID');
    }
    if (name === 'run_inline' || name === 'workflow_run_inline') {
      if (!Array.isArray(a.steps)) throw new Error('RUN_INLINE_NEEDS_STEPS');
      if (a.id) program.id = a.id;
    }
    const { runId, done } = await service.startRun(program, a.input ?? {});
    done.catch(() => {});
    const waitMs = Number.isFinite(a.waitMs) ? Math.min(MAX_WAIT_MS, Math.max(0, a.waitMs)) : 30_000;
    if (waitMs === 0) return withIdentity({ runId, status: 'running' }, service);
    const outcome = await waitForDone(done, waitMs);
    if (outcome === 'timeout') return withIdentity({ runId, status: 'running', waitedMs: waitMs }, service);
    return withIdentity(withHints(await service.inspectRun(runId)), service);
  }

  if (name === 'resume' || name === 'workflow_resume') {
    const { runId, done } = await service.resumeRun(a.runId, a.patch ? { patch: a.patch } : {});
    done.catch(() => {});
    const waitMs = Number.isFinite(a.waitMs) ? Math.min(MAX_WAIT_MS, Math.max(0, a.waitMs)) : 30_000;
    if (waitMs === 0) return withIdentity({ runId, status: 'running' }, service);
    const outcome = await waitForDone(done, waitMs);
    if (outcome === 'timeout') return withIdentity({ runId, status: 'running', waitedMs: waitMs }, service);
    return withIdentity(withHints(await service.inspectRun(runId)), service);
  }

  if (name === 'wait' || name === 'workflow_wait') return withIdentity(await service.waitRun(a.runId, { timeoutMs: a.timeoutMs }), service);
  if (name === 'compare' || name === 'workflow_compare') return service.compareRuns(a.runA, a.runB);
  if (name === 'stats' || name === 'workflow_stats') return service.stats({ days: a.days });
  if (name === 'status' || name === 'workflow_status') return service.listRuns(a.limit ?? 20);
  if (name === 'inspect' || name === 'workflow_inspect') return withHints(await service.inspectRun(a.runId, { verbose: a.verbose === true }));
  if (name === 'result' || name === 'workflow_result') return service.getResult(a.runId, typeof a.stepId === 'string' && a.stepId !== '' ? { stepId: a.stepId } : {});
  if (name === 'cancel' || name === 'workflow_cancel') return service.cancelRun(a.runId, a.kill === true ? { kill: true } : {});
  if (name === 'recover' || name === 'workflow_recover') return { recovered: await service.recoverRuns() };

  throw new Error(`UNKNOWN_TOOL:${name}`);
}

export { textResult, structuredError, withHints, withIdentity };
