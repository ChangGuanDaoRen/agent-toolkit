#!/usr/bin/env node
// CLI：run / inspect / cancel / recover / list。成功退出码 0，失败 1。
// 不直接 process.exit()，只设 exitCode，避免管道上 stdout 被截断。
//
// 隔离约定：一个车间＝一个进程。
//   node src/main.mjs --workshop C:/projects/A run ...
// 会把数据根指到 <车间>/.my-workshop、程序根指到 <车间>/programs，
// 并把 <车间> 记进 run.json / summary.json。两个车间就是两个进程，互不共享内存与目录。
import path from 'node:path';
import fs from 'node:fs/promises';
import { describeConfig } from './core/config.mjs';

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

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

const [argv, globals] = takeOptions(process.argv.slice(2), ['--workshop']);
if (globals.workshop !== undefined) {
  const workshopRoot = path.resolve(globals.workshop);
  process.env.MY_WORKSHOP_WORKSHOP_DIR = workshopRoot;
  process.env.MY_WORKSHOP_DATA_DIR = path.join(workshopRoot, '.my-workshop');
  process.env.MY_WORKSHOP_PROGRAMS_DIR = path.join(workshopRoot, 'programs');
}

// 环境变量定下后才加载 service：程序根与数据根都在模块加载时读取
const service = await import('./core/service.mjs');

async function main(args) {
  const [command, ...tail] = args;

  if (command === 'run') {
    const [rest, options] = takeOptions(tail, ['--timeout', '--step-timeout', '--program']);

    // 两种入口：库里已有程序的 id，或运行时提交的一整份程序（文件 / stdin）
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
        return fail('用法: run <programId> <inputJson> [--timeout ms] [--step-timeout ms]\n     或: run --program <file|-> <inputJson>');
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

  if (command === 'resume') {
    const [rest, options] = takeOptions(tail, ['--patch', '--timeout', '--step-timeout']);
    const [runId] = rest;
    if (!runId) return fail('用法: resume <runId> [--patch {}] [--timeout ms]\n  把已经成功的步骤继承下来，从失败那一步接着跑；--patch 可以改失败步骤的输入');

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
        root: process.env.MY_WORKSHOP_WORKSHOP_DIR ?? null,
        dataDir: process.env.MY_WORKSHOP_DATA_DIR ?? null,
        programsDir: process.env.MY_WORKSHOP_PROGRAMS_DIR ?? null,
      },
      model: describeConfig().llm,
      programs: service.describePrograms(),
      capabilities: service.describeCapabilities(),
    });
    return 0;
  }

  return fail(`未知命令: ${command ?? '(空)'}；可用: run / resume / inspect / cancel / recover / config / list`);
}

main(argv).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.exitCode = fail(err?.message ?? err);
  },
);
