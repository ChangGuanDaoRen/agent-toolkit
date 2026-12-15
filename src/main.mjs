#!/usr/bin/env node
// agent-toolkit CLI（旧名 my-workshop CLI）。
// 命令组：
//   capability list|inspect|invoke
//   workflow list|validate|run|inspect|status|result|wait|resume|cancel|recover|compare|stats
//   mcp list|status|tools|call|refresh|enable|disable
//   config / list / version / help
// 旧顶层命令（run / resume / inspect / cancel / recover / config / list）保留为别名。
// 成功退出码 0，失败 1；不直接 process.exit()，只设 exitCode，避免管道上 stdout 被截断。
//
// 所有入口（CLI / MCP Server / Panel / Worker）共用 src/core/runtime.mjs 的初始化：
// 工作区解析 → 本地能力注册 → MCP Client（CLI 惰性连接，只在用到 mcp.* 时）→ Workflow 加载。
// CLI 退出（含异常）时关闭自己创建的 MCP Client（finally），不留 MCP 子进程。
import path from 'node:path';
import fs from 'node:fs/promises';
import { describeConfig } from './core/config.mjs';
import { createToolkitRuntime } from './core/runtime.mjs';
import { createCliApprovalProvider } from './core/approval.mjs';

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(message, code = 1) {
  process.stderr.write(`${JSON.stringify({ error: String(message) }, null, 2)}\n`);
  return code;
}

function takeOptions(argv, names) {
  const rest = [];
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (names.includes(item)) {
      options[item.slice(2)] = argv[index + 1];
      index += 1;
      continue;
    }
    rest.push(item);
  }
  return [rest, options];
}

function hasFlag(argv, name) {
  return argv.includes(name);
}

function withoutFlags(argv, names) {
  return argv.filter((item) => !names.includes(item));
}

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

const HELP = `agent-toolkit — 统一 Capability 工具集（native / llm / mcp）+ 可选 Workflow Runtime

用法: agent-toolkit [--workspace <目录>] <命令> [参数]
      （--workshop 是 --workspace 的兼容别名；环境变量 AGENT_TOOLKIT_WORKSPACE_DIR / AGENT_TOOLKIT_WORKSHOP_DIR 同理）

Capability（直接调用）:
  capability list [--detail summary|full] [--include-workflow] [--provider native|llm|mcp]
  capability inspect <id>              查看完整合同（旧 ID 也可，按别名解析）
  capability invoke <id> [inputJson] [--approved]
      统一 invoke：exposure 必须为 direct；approval 非 none 时需要人工确认（--approved 是 CLI 人工入口，
      不是模型参数；MCP 的 capability_invoke 没有 approved 参数，没有可信审批来源时 fail closed）

Workflow（多能力组合执行）:
  workflow list
  workflow validate <id | --program <file|->>
  workflow run <id|--program <file|->> [inputJson] [--timeout ms] [--step-timeout ms]
  workflow inspect <runId> [--verbose]
  workflow status [--limit N]
  workflow result <runId> [stepId]
  workflow wait <runId> [--timeout ms]
  workflow resume <runId> [--patch {}] [--acknowledge-unknown] [--timeout ms]
      OUTCOME_UNKNOWN 的步骤必须核对后再带 --acknowledge-unknown 续跑
  workflow cancel <runId>
  workflow recover
  workflow compare <runA> <runB>
  workflow stats [--days N]

MCP Client（外部 MCP Server）:
  mcp list | mcp status [serverId]
  mcp tools <serverId>
  mcp call <serverId> <tool> [argsJson] [--allow-private] [--allow-insecure-http]
  mcp refresh [serverId]
  mcp enable|disable <serverId>

兼容的旧命令: run / resume / inspect / cancel / recover / config / list

环境变量: AGENT_TOOLKIT_*（旧 MY_WORKSHOP_* 兼容；新名优先）
  WORKSPACE_DIR / DATA_DIR / PROGRAMS_DIR / READ_ROOTS / CONFIG / LLM_* / MCP_CONFIG / NO_MCP / ...
`;

const [argv, globals] = takeOptions(process.argv.slice(2), ['--workspace', '--workshop']);
const workspaceArg = globals.workspace ?? globals.workshop ?? undefined;
const allowPrivateNetwork = hasFlag(argv, '--allow-private');
const allowInsecureHttp = hasFlag(argv, '--allow-insecure-http');

// 与 MCP Server / Panel / Worker 共用同一套 Runtime 初始化；CLI 的 MCP 连接是惰性的：
// 纯本地命令（capability list、纯 Native Workflow）不会触发任何外部 MCP 连接。
const runtime = await createToolkitRuntime({
  workspace: workspaceArg,
  mcp: { lazy: true, allowPrivateNetwork, allowInsecureHttp },
  workflows: { enabled: true },
  log: (line) => process.stderr.write(`${line}\n`),
});
const service = runtime.service;

/** 用到 mcp.* 能力（或找不到程序可能是缺 MCP 能力没加载上）时才连 MCP，然后重载 Workflow。 */
async function ensureForProgram(programRef) {
  if (!runtime.mcpEnabled) return;
  const hasMcpStep = (steps) => Array.isArray(steps) && steps.some((s) => String(s?.capability ?? '').startsWith('mcp.'));
  let needs = false;
  if (typeof programRef === 'string') {
    if (!service.listPrograms().includes(programRef)) needs = true;
    else {
      try { needs = hasMcpStep(service.describeProgramOne(programRef).steps); } catch { needs = false; }
    }
  } else if (programRef && typeof programRef === 'object') {
    needs = hasMcpStep(programRef.steps);
  }
  if (needs) {
    await runtime.ensureMcp();
    await runtime.reloadWorkflows();
  }
}

async function doRun(args) {
  const [rest, options] = takeOptions(args, ['--timeout', '--step-timeout', '--program']);

  let programRef;
  let inputJson;
  if (options.program !== undefined) {
    try {
      const raw = options.program === '-' ? await readStdin() : await fs.readFile(path.resolve(options.program), 'utf8');
      programRef = JSON.parse(raw);
    } catch (err) {
      return fail(`--program 读不出合法 JSON: ${err.message}`);
    }
    [inputJson] = rest;
  } else {
    [programRef, inputJson] = rest;
    if (!programRef) {
      return fail('用法: workflow run <programId> <inputJson> [--timeout ms] [--step-timeout ms]\n     或: workflow run --program <file|-> <inputJson>');
    }
  }

  let input = {};
  if (inputJson !== undefined) {
    try {
      input = JSON.parse(inputJson);
    } catch (err) {
      return fail(`inputJson 不是合法 JSON: ${err.message}`);
    }
  }

  await ensureForProgram(programRef);
  if (typeof programRef === 'string' && !service.listPrograms().includes(programRef)) {
    const errs = runtime.workflowErrors.filter((item) => item.program === programRef);
    if (errs.length > 0) {
      return fail(`WORKFLOW_UNAVAILABLE:${programRef}: ${errs.map((e) => e.error).join('; ')}`);
    }
  }

  const opts = {};
  if (options.timeout !== undefined) opts.timeoutMs = Number(options.timeout);
  if (options['step-timeout'] !== undefined) opts.stepTimeoutMs = Number(options['step-timeout']);

  const { runId, done } = await service.startRun(programRef, input, opts);
  const summary = await done;
  const result = await service.getResult(runId);
  print({ summary, result });
  return summary.status === 'succeeded' ? 0 : 1;
}

async function doResume(args) {
  const acknowledgeUnknown = hasFlag(args, '--acknowledge-unknown');
  const cleaned = withoutFlags(args, ['--acknowledge-unknown']);
  const [rest, options] = takeOptions(cleaned, ['--patch', '--timeout', '--step-timeout']);
  const [runId] = rest;
  if (!runId) return fail('用法: workflow resume <runId> [--patch {}] [--acknowledge-unknown] [--timeout ms]\n  把已经成功的步骤继承下来，从失败那一步接着跑；--patch 可以改失败步骤的输入');

  const opts = {};
  if (options['timeout'] !== undefined) opts.timeoutMs = Number(options.timeout);
  if (options['step-timeout'] !== undefined) opts.stepTimeoutMs = Number(options['step-timeout']);
  if (options.patch !== undefined) {
    try {
      opts.patch = JSON.parse(options.patch);
    } catch (err) {
      return fail(`--patch 不是合法 JSON: ${err.message}`);
    }
  }
  if (acknowledgeUnknown) opts.acknowledgeUnknown = true;

  const { runId: nextId, done } = await service.resumeRun(runId, opts);
  const summary = await done;
  const result = await service.getResult(nextId);
  print({ summary, result });
  return summary.status === 'succeeded' ? 0 : 1;
}

async function doValidate(args) {
  const [rest, options] = takeOptions(args, ['--program']);
  if (options.program !== undefined) {
    let program;
    try {
      const raw = options.program === '-' ? await readStdin() : await fs.readFile(path.resolve(options.program), 'utf8');
      program = JSON.parse(raw);
    } catch (err) {
      return fail(`--program 读不出合法 JSON: ${err.message}`);
    }
    await ensureForProgram(program);
    print(await service.validateProgram(program));
    return 0;
  }
  const [programId] = rest;
  if (!programId) return fail('用法: workflow validate <programId> | workflow validate --program <file|->');
  await ensureForProgram(programId);
  print(await service.validateProgram(programId));
  return 0;
}

async function doCapability(args) {
  const [sub, ...rest] = args;
  if (sub === 'list') {
    const detail = hasFlag(rest, '--detail')
      ? rest[rest.indexOf('--detail') + 1] === 'full' ? 'full' : 'summary'
      : 'summary';
    const includeWorkflow = hasFlag(rest, '--include-workflow');
    const providerIdx = rest.indexOf('--provider');
    const provider = providerIdx >= 0 ? rest[providerIdx + 1] : undefined;
    const entries = service.describeAll(detail).capabilities.filter((item) => {
      if (provider && item.provider?.type !== provider) return false;
      return includeWorkflow || service.exposureOf(item.id) === 'direct';
    });
    print({ detail, includeWorkflow, provider: provider ?? null, count: entries.length, capabilities: entries });
    return 0;
  }
  if (sub === 'inspect' || sub === 'get') {
    const [id] = rest;
    if (!id) return fail('用法: capability inspect <id>');
    print(service.describeOne(id, 'full'));
    return 0;
  }
  if (sub === 'invoke') {
    const cleaned = withoutFlags(rest, ['--approved']);
    const [id, inputJson] = cleaned;
    if (!id) return fail('用法: capability invoke <id> [inputJson] [--approved]');
    let input = {};
    if (inputJson !== undefined) {
      try {
        input = JSON.parse(inputJson);
      } catch (err) {
        return fail(`inputJson 不是合法 JSON: ${err.message}`);
      }
    }
    if (id.startsWith('mcp.') && runtime.mcpEnabled) {
      await runtime.ensureMcp();
      await runtime.reloadWorkflows();
    }
    const ctx = { invokeMode: 'direct' };
    // CLI 人工确认入口：只有用户在命令行显式输入 --approved 才注入审批 Provider；
    // 不是模型参数，不来自 Workflow JSON。
    if (hasFlag(rest, '--approved')) ctx.approvalProvider = createCliApprovalProvider({ approved: true });
    const result = await service.invokeCapability(id, input, ctx);
    print(result);
    return result.ok ? 0 : 1;
  }
  return fail(`未知 capability 子命令: ${sub ?? '(空)'}；可用: list / inspect / invoke`);
}

async function doWorkflow(args) {
  const [sub, ...rest] = args;
  if (sub === 'list') {
    // 有文件型 Workflow 因为缺 mcp.* 能力没加载上时，才连接 MCP 后重载一次（纯本地工作流不触发连接）
    if (runtime.mcpEnabled && runtime.workflowErrors.some((item) => /UNKNOWN_CAPABILITY:mcp\./.test(String(item.error ?? '')))) {
      try {
        await runtime.ensureMcp();
        await runtime.reloadWorkflows();
      } catch (err) {
        return fail(`MCP 初始化失败: ${err?.message ?? err}`);
      }
    }
    print({ workflows: service.describePrograms(), errors: runtime.workflowErrors });
    return 0;
  }
  if (sub === 'validate') return doValidate(rest);
  if (sub === 'run' || sub === 'run_inline') return doRun(rest);
  if (sub === 'resume') return doResume(rest);
  if (sub === 'inspect') {
    const [runId] = rest;
    if (!runId) return fail('用法: workflow inspect <runId> [--verbose]');
    print(await service.inspectRun(runId, { verbose: hasFlag(rest, '--verbose') }));
    return 0;
  }
  if (sub === 'status') {
    const idx = rest.indexOf('--limit');
    const limit = idx >= 0 ? Number(rest[idx + 1]) : 20;
    print(await service.listRuns(limit));
    return 0;
  }
  if (sub === 'result') {
    const [runId, stepId] = rest;
    if (!runId) return fail('用法: workflow result <runId> [stepId]');
    print(await service.getResult(runId, typeof stepId === 'string' && stepId !== '' ? { stepId } : {}));
    return 0;
  }
  if (sub === 'wait') {
    const [rest2, options] = takeOptions(rest, ['--timeout']);
    const [runId] = rest2;
    if (!runId) return fail('用法: workflow wait <runId> [--timeout ms]');
    print(service.waitRun(runId, { timeoutMs: options.timeout !== undefined ? Number(options.timeout) : 30_000 }));
    return 0;
  }
  if (sub === 'cancel') {
    const [runId] = rest;
    if (!runId) return fail('用法: workflow cancel <runId>');
    print(await service.cancelRun(runId));
    return 0;
  }
  if (sub === 'recover') {
    print({ recovered: await service.recoverRuns() });
    return 0;
  }
  if (sub === 'compare') {
    const [runA, runB] = rest;
    if (!runA || !runB) return fail('用法: workflow compare <runA> <runB>');
    print(await service.compareRuns(runA, runB));
    return 0;
  }
  if (sub === 'stats') {
    const [rest2, options] = takeOptions(rest, ['--days']);
    const days = options.days !== undefined ? Number(options.days) : 7;
    print(await service.stats({ days }));
    return 0;
  }
  return fail(`未知 workflow 子命令: ${sub ?? '(空)'}；可用: list / validate / run / inspect / status / result / wait / resume / cancel / recover / compare / stats`);
}

async function doMcp(args) {
  const [sub, ...rest] = args;
  const cleaned = withoutFlags(rest, ['--allow-private', '--allow-insecure-http', '--approved']);
  if (sub === 'list' || sub === 'status') {
    const manager = await runtime.ensureMcp().catch(() => null);
    if (!manager) return fail(`MCP 未启用或初始化失败: ${runtime.mcpError ?? 'AGENT_TOOLKIT_NO_MCP=1'}`);
    print(manager.status(cleaned[0]));
    return 0;
  }
  const manager = await runtime.ensureMcp().catch((err) => { fail(String(err?.message ?? err)); return null; });
  if (!manager) return 1;
  if (sub === 'tools') {
    const [serverId] = cleaned;
    if (!serverId) return fail('用法: mcp tools <serverId>');
    await manager.connect(serverId);
    print(manager.listTools(serverId));
    return 0;
  }
  if (sub === 'refresh') {
    const [serverId] = cleaned;
    if (serverId) print((await manager.refreshTools(serverId)).map((t) => t.name));
    else {
      const results = [];
      for (const id of manager.serverIds()) {
        try { results.push({ id, tools: (await manager.refreshTools(id)).map((t) => t.name) }); }
        catch (err) { results.push({ id, error: String(err?.message ?? err) }); }
      }
      print(results);
    }
    return 0;
  }
  if (sub === 'call') {
    const [serverId, tool, argsJson] = cleaned;
    if (!serverId || !tool) return fail('用法: mcp call <serverId> <tool> [argsJson] [--approved]');
    let input = {};
    if (argsJson !== undefined) {
      try { input = JSON.parse(argsJson); } catch (err) { return fail(`argsJson 不是合法 JSON: ${err.message}`); }
    }
    // 原始 mcp call 也走统一策略（exposure + approval）：不再是绕过审批的后门。
    // 未注册（被禁用/不在白名单）的工具直接拒绝；需要审批的工具必须由用户显式 --approved。
    const id = `mcp.${serverId}.${tool}`;
    if (!service.hasCapability(id)) {
      return fail(`MCP_TOOL_UNAVAILABLE:${id}（未注册：Server 未启用、工具被策略禁用或不在白名单）`);
    }
    const ctx = { invokeMode: 'direct' };
    if (hasFlag(rest, '--approved')) ctx.approvalProvider = createCliApprovalProvider({ approved: true });
    const result = await service.invokeCapability(id, input, ctx);
    print(result);
    return result.ok ? 0 : 1;
  }
  if (sub === 'enable' || sub === 'disable') {
    const [serverId] = cleaned;
    if (!serverId) return fail(`用法: mcp ${sub} <serverId>`);
    await manager.setEnabled(serverId, sub === 'enable');
    print(manager.status(serverId));
    return 0;
  }
  return fail(`未知 mcp 子命令: ${sub ?? '(空)'}；可用: list / status / tools / call / refresh / enable / disable`);
}

async function main(args) {
  const [command, ...tail] = args;

  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(HELP);
    return 0;
  }
  if (command === 'version' || command === '--version' || command === '-v') {
    print({ name: 'agent-toolkit', version: '0.3.0' });
    return 0;
  }

  if (command === 'capability') return doCapability(tail);
  if (command === 'workflow') return doWorkflow(tail);
  if (command === 'mcp') return doMcp(tail);

  // 旧顶层命令（兼容）
  if (command === 'run') return doRun(tail);
  if (command === 'resume') return doResume(tail);
  if (command === 'inspect') {
    const [runId] = tail;
    if (!runId) return fail('用法: inspect <runId>');
    print(await service.inspectRun(runId));
    return 0;
  }
  if (command === 'cancel') {
    const [runId] = tail;
    if (!runId) return fail('用法: cancel <runId>');
    print(await service.cancelRun(runId));
    return 0;
  }
  if (command === 'recover') {
    print({ recovered: await service.recoverRuns() });
    return 0;
  }
  if (command === 'config') {
    print(describeConfig());
    return 0;
  }
  if (command === 'list') {
    print({
      workspace: runtime.workspace,
      model: describeConfig().llm,
      workflows: service.describePrograms(),
      workflowErrors: runtime.workflowErrors,
      capabilities: service.describeCapabilities(),
    });
    return 0;
  }

  return fail(`未知命令: ${command ?? '(空)'}；跑 agent-toolkit help 看全部命令`);
}

main(argv).then(
  async (code) => {
    await runtime.close();
    process.exitCode = code;
  },
  async (err) => {
    await runtime.close();
    process.exitCode = fail(err?.message ?? err);
  },
);
