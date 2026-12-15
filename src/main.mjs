#!/usr/bin/env node
// agent-toolkit CLI（旧名 my-workshop CLI）。
// 命令组：
//   capability list|inspect|invoke
//   workflow list|validate|run|inspect|status|result|wait|resume|cancel|recover|compare|stats
//   mcp list|status|tools|call|refresh
//   config / list / version / help
// 旧顶层命令（run / resume / inspect / cancel / recover / config / list）全部保留为别名。
// 成功退出码 0，失败 1；不直接 process.exit()，只设 exitCode，避免管道上 stdout 被截断。
//
// 隔离约定：一个工作区＝一个进程。
//   node src/main.mjs --workshop C:/projects/A workflow run ...
// 数据根指向 <工作区>/.agent-toolkit（旧 .my-workshop 兼容），工作流根指向 <工作区>/workflows（旧 programs 兼容）。
import path from 'node:path';
import fs from 'node:fs/promises';
import { describeConfig } from './core/config.mjs';
import { applyWorkspaceEnv } from './core/workspace.mjs';

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(message, code = 1) {
  process.stderr.write(`${JSON.stringify({ error: String(message) }, null, 2)}\n`);
  return code;
}

// 取出 --key value 形式的选项，返回 [剩余参数, 选项表]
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

用法: agent-toolkit [--workshop <目录>] <命令> [参数]

Capability（直接调用）:
  capability list [--detail summary|full] [--include-workflow] [--provider native|llm|mcp]
  capability inspect <id>              查看完整合同（旧 ID 也可，按别名解析）
  capability invoke <id> [inputJson] [--approved]   统一 invoke（策略检查 + 输入输出校验）

Workflow（多能力组合执行）:
  workflow list
  workflow validate <id | --program <file|->>
  workflow run <id|--program <file|->> [inputJson] [--timeout ms] [--step-timeout ms]
  workflow inspect <runId> [--verbose]
  workflow status [--limit N]
  workflow result <runId> [stepId]
  workflow wait <runId> [--timeout ms]
  workflow resume <runId> [--patch {}",  --timeout ms]
  workflow cancel <runId>
  workflow recover
  workflow compare <runA> <runB>
  workflow stats [--days N]

MCP Client（外部 MCP Server）:
  mcp list | mcp status [serverId]
  mcp tools <serverId>
  mcp call <serverId> <tool> [argsJson] [--allow-private]
  mcp refresh [serverId]

兼容的旧命令: run / resume / inspect / cancel / recover / config / list

环境变量: AGENT_TOOLKIT_*（旧 MY_WORKSHOP_* 兼容；新名优先）
  DATA_DIR / WORKSHOP_DIR / PROGRAMS_DIR / READ_ROOTS / CONFIG / LLM_* / MCP_CONFIG / ...
`;

const [argv, globals] = takeOptions(process.argv.slice(2), ['--workshop']);
if (globals.workshop !== undefined) {
  const workshopRoot = path.resolve(globals.workshop);
  applyWorkspaceEnv(workshopRoot);
}

// 环境变量定下后才加载 service：程序根与数据根都在模块加载时读取
const service = await import('./core/service.mjs');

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
  const [rest, options] = takeOptions(args, ['--patch', '--timeout', '--step-timeout']);
  const [runId] = rest;
  if (!runId) return fail('用法: workflow resume <runId> [--patch {}] [--timeout ms]\n  把已经成功的步骤继承下来，从失败那一步接着跑；--patch 可以改失败步骤的输入');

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
    print(await service.validateProgram(program));
    return 0;
  }
  const [programId] = rest;
  if (!programId) return fail('用法: workflow validate <programId> | workflow validate --program <file|->');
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
    const result = await service.invokeCapability(id, input, {
      enforceApproval: true,
      approved: hasFlag(rest, '--approved'),
    });
    print(result);
    return result.ok ? 0 : 1;
  }
  return fail(`未知 capability 子命令: ${sub ?? '(空)'}；可用: list / inspect / invoke`);
}

async function doWorkflow(args) {
  const [sub, ...rest] = args;
  if (sub === 'list') {
    print({ workflows: service.describePrograms() });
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
  const allowPrivateNetwork = hasFlag(rest, '--allow-private');
  const cleaned = withoutFlags(rest, ['--allow-private']);
  if (sub === 'list' || sub === 'status') {
    print((await service.initMcp({ connect: false, allowPrivateNetwork })).status(cleaned[0]));
    return 0;
  }
  const manager = await service.initMcp({ connect: false, allowPrivateNetwork });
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
    if (!serverId || !tool) return fail('用法: mcp call <serverId> <tool> [argsJson]');
    let input = {};
    if (argsJson !== undefined) {
      try { input = JSON.parse(argsJson); } catch (err) { return fail(`argsJson 不是合法 JSON: ${err.message}`); }
    }
    const result = await manager.callTool(serverId, tool, input);
    print(result);
    return 0;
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
    print({ name: 'agent-toolkit', version: '0.2.0' });
    return 0;
  }

  // 新旧命令组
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
      workshop: {
        root: process.env.AGENT_TOOLKIT_WORKSHOP_DIR ?? process.env.MY_WORKSHOP_WORKSHOP_DIR ?? null,
        dataDir: process.env.AGENT_TOOLKIT_DATA_DIR ?? process.env.MY_WORKSHOP_DATA_DIR ?? null,
        programsDir: process.env.AGENT_TOOLKIT_PROGRAMS_DIR ?? process.env.MY_WORKSHOP_PROGRAMS_DIR ?? null,
      },
      model: describeConfig().llm,
      programs: service.describePrograms(),
      capabilities: service.describeCapabilities(),
    });
    return 0;
  }

  return fail(`未知命令: ${command ?? '(空)'}；跑 agent-toolkit help 看全部命令`);
}

main(argv).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.exitCode = fail(err?.message ?? err);
  },
);
