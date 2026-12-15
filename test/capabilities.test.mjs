// 能力与独立进程相关行为的测试：超时 / 大输出挪盘 / 遗留 run 补摘要 / 模型调用 / 端到端交付。
// 全部用 mkdtemp 造临时目录，数据根目录也顶到临时目录，跑完删掉。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { registerCapability, registerProgram } from '../src/core/registry.mjs';
import { complete } from '../src/core/llm-client.mjs';
import * as service from '../src/core/service.mjs';

let tmpRoot;
const scratchDirs = [];

before(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-caps-'));
  process.env.MY_WORKSHOP_DATA_DIR = tmpRoot;
});

after(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
  for (const dir of scratchDirs) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function scratch(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

async function exists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function readEvents(runId) {
  const file = path.join(tmpRoot, 'runs', runId, 'logs', 'events.jsonl');
  const text = await fs.readFile(file, 'utf8');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
}

// 21
test('单步超时：能力不理会 signal 也会被 race 掐断，重试一次后失败', async () => {
  let calls = 0;
  registerCapability('never-cap', {
    boundary: 'transform',
    effect: 'pure',
    reversible: true,
    writes: false,
    timeoutMs: 50,
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: { type: 'object', additionalProperties: false, properties: {} },
    run: async () => {
      calls += 1;
      // 故意不接 signal，也不 resolve
      return new Promise(() => {});
    },
  });
  registerProgram('never-program', { id: 'never-program', title: '挂死程序', version: '0.1.0' }, {
    steps: [{ id: 'hang', capability: 'never-cap', input: {} }],
  });

  const started = Date.now();
  const { runId, done } = await service.startRun('never-program', {});
  const summary = await done;
  const elapsed = Date.now() - started;

  assert.equal(summary.status, 'failed');
  assert.match(summary.steps[0].error, /STEP_TIMEOUT:never-cap:50ms/);
  assert.equal(summary.steps[0].errorCode, 'STEP_TIMEOUT');
  assert.equal(summary.steps[0].attempts, 2); // 超时是可重试错误，非 commit 补一次
  assert.equal(calls, 2);
  assert.ok(elapsed < 2000, `超时该在 100ms 量级，实际 ${elapsed}ms`);

  const events = await readEvents(runId);
  assert.equal(events.filter((event) => event.status === 'retrying').length, 1);
});

// 22
test('大输出挪到 logs/steps/：summary 只留指针，getResult 能还原', async () => {
  const big = 'x'.repeat(5000);
  registerCapability('big-cap', {
    boundary: 'transform',
    effect: 'pure',
    reversible: true,
    writes: false,
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: {
      type: 'object',
      required: ['text'],
      additionalProperties: false,
      properties: { text: { type: 'string' } },
    },
    run: async () => ({ text: big }),
  });
  registerProgram('big-program', { id: 'big-program', title: '大输出程序', version: '0.1.0' }, {
    steps: [{ id: 'make', capability: 'big-cap', input: {} }],
  });

  const { runId, done } = await service.startRun('big-program', {});
  const summary = await done;
  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.steps[0].output.elided, true);
  assert.equal(summary.steps[0].output.bytes, Buffer.byteLength(JSON.stringify({ text: big })));

  const refFile = path.join(tmpRoot, 'runs', runId, summary.steps[0].output.ref);
  assert.equal(await exists(refFile), true);

  const result = await service.getResult(runId);
  assert.equal(result.output.text, big);
});

// 23
test('遗留 run：pid 不在 → recoverRuns 补 abandoned；有 cancel.json → 补 cancelled，步骤状态从事件还原', async () => {
  const today = new Date();
  const stamp = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
  const runId = `run-${stamp}-777`;
  const dir = path.join(tmpRoot, 'runs', runId);
  await fs.mkdir(path.join(dir, 'logs'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'run.json'),
    JSON.stringify({
      runId,
      programId: 'ghost',
      pid: 999999, // 不存在的 pid
      startedAt: '2026-12-02T00:00:00.000Z',
      programHash: 'x',
      steps: [
        { id: 'one', capability: 'read-file' },
        { id: 'two', capability: 'write-file' },
      ],
    }),
    'utf8',
  );
  await fs.writeFile(
    path.join(dir, 'logs', 'events.jsonl'),
    `${[
      { seq: 1, at: '2026-12-02T00:00:01.000Z', stepId: 'one', capability: 'read-file', status: 'running' },
      { seq: 2, at: '2026-12-02T00:00:02.000Z', stepId: 'one', capability: 'read-file', status: 'succeeded' },
      { seq: 3, at: '2026-12-02T00:00:03.000Z', stepId: 'two', capability: 'write-file', status: 'running' },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n')}\n`,
    'utf8',
  );

  const recovered = await service.recoverRuns();
  assert.ok(recovered.some((item) => item.runId === runId && item.status === 'abandoned'));

  const inspected = await service.inspectRun(runId);
  assert.equal(inspected.state, 'abandoned');
  assert.equal(inspected.summary.steps[0].status, 'succeeded');
  assert.equal(inspected.summary.steps[1].status, 'abandoned');
  assert.equal(inspected.summary.reason, 'process-gone');

  // 另一个遗留 run 带着取消标记 → cancelled
  const cancelledId = `run-${stamp}-778`;
  const cancelledDir = path.join(tmpRoot, 'runs', cancelledId);
  await fs.mkdir(path.join(cancelledDir, 'logs'), { recursive: true });
  await fs.writeFile(
    path.join(cancelledDir, 'run.json'),
    JSON.stringify({ runId: cancelledId, pid: 999999, steps: [{ id: 'one', capability: 'read-file' }] }),
    'utf8',
  );
  await fs.writeFile(path.join(cancelledDir, 'logs', 'cancel.json'), JSON.stringify({ requestedAt: 'x' }), 'utf8');
  await service.recoverRuns();

  const cancelledSummary = await service.inspectRun(cancelledId);
  assert.equal(cancelledSummary.state, 'cancelled');
  assert.equal(cancelledSummary.summary.reason, 'cancel-requested');
});

// 24
test('模型调用：本地假端点，schema 校验通过；第一次坏 JSON 会修一次；未配置报 LLM_NOT_CONFIGURED', async () => {
  const replies = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      JSON.parse(body); // 请求必须是合法 JSON
      const reply = replies.shift() ?? { role: 'assistant', content: '{"verdict":"pass"}' };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'fake-model',
          choices: [{ message: reply }],
          usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const saved = {
    url: process.env.MY_WORKSHOP_LLM_URL,
    key: process.env.MY_WORKSHOP_LLM_KEY,
    model: process.env.MY_WORKSHOP_LLM_MODEL,
  };
  process.env.MY_WORKSHOP_LLM_URL = `http://127.0.0.1:${port}/v1/chat/completions`;
  process.env.MY_WORKSHOP_LLM_KEY = 'test-key';
  process.env.MY_WORKSHOP_LLM_MODEL = 'fake-model';

  try {
    const schema = {
      type: 'object',
      required: ['verdict'],
      additionalProperties: false,
      properties: { verdict: { type: 'string', enum: ['pass', 'fail'] } },
    };

    const ok = await complete({ system: '测试', user: '判一下', schema });
    assert.equal(ok.json.verdict, 'pass');
    assert.equal(ok.attempts, 1);
    assert.equal(ok.model, 'fake-model');
    assert.equal(ok.usage.total_tokens, 18);
    assert.equal(typeof ok.promptSha256, 'string');
    assert.equal(typeof ok.outputSha256, 'string');

    // 第一次给出坏 JSON，第二次给出合格 JSON：能力内部修一次，不算 runner 重试
    replies.push({ role: 'assistant', content: '我觉得可以过' });
    replies.push({ role: 'assistant', content: '{"verdict":"fail"}' });
    const repaired = await complete({ system: '测试', user: '判一下', schema });
    assert.equal(repaired.json.verdict, 'fail');
    assert.equal(repaired.attempts, 2);

    // 两次都坏 → LLM_OUTPUT_INVALID，且标成不可重试（runner 重试没意义）
    replies.push({ role: 'assistant', content: '还是不对' });
    replies.push({ role: 'assistant', content: '{"verdict":"maybe"}' });
    await assert.rejects(complete({ system: '测试', user: '判一下', schema }), (error) => {
      assert.match(error.message, /LLM_OUTPUT_INVALID/);
      assert.equal(error.retryable, false);
      return true;
    });
  } finally {
    server.close();
    if (saved.url === undefined) delete process.env.MY_WORKSHOP_LLM_URL;
    else process.env.MY_WORKSHOP_LLM_URL = saved.url;
    if (saved.key === undefined) delete process.env.MY_WORKSHOP_LLM_KEY;
    else process.env.MY_WORKSHOP_LLM_KEY = saved.key;
    if (saved.model === undefined) delete process.env.MY_WORKSHOP_LLM_MODEL;
    else process.env.MY_WORKSHOP_LLM_MODEL = saved.model;
  }

  delete process.env.MY_WORKSHOP_LLM_URL;
  delete process.env.MY_WORKSHOP_LLM_BASE_URL;
  delete process.env.MY_WORKSHOP_LLM_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  // 用一份空配置顶掉用户级配置，确保“未配置”是可测的
  const emptyConfig = path.join(await scratch('ws-empty-config-'), 'config.json');
  await fs.writeFile(emptyConfig, '{}', 'utf8');
  process.env.MY_WORKSHOP_CONFIG = emptyConfig;
  try {
    await assert.rejects(complete({ system: '测试', user: 'x' }), /LLM_NOT_CONFIGURED/);
  } finally {
    delete process.env.MY_WORKSHOP_CONFIG;
  }
});

// 25
test('跨进程取消：只写标记、不杀宿主进程；目标不合作时如实报 cancelling', async () => {
  const { spawn } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const root = path.resolve(import.meta.dirname, '..');
  const serviceUrl = pathToFileURL(path.join(root, 'src', 'core', 'service.mjs')).href;
  const registryUrl = pathToFileURL(path.join(root, 'src', 'core', 'registry.mjs')).href;

  const script = `
    import * as service from ${JSON.stringify(serviceUrl)};
    import { registerCapability, registerProgram } from ${JSON.stringify(registryUrl)};
    registerCapability('child-sleep', {
      boundary: 'transform', effect: 'pure', reversible: true, writes: false,
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      outputSchema: { type: 'object', additionalProperties: false, properties: {} },
      run: () => new Promise(() => {}),
    });
    registerProgram('child-sleep-program', { id: 'child-sleep-program', title: '子进程慢程序', version: '0.1.0' }, {
      steps: [{ id: 'hang', capability: 'child-sleep', input: {} }],
    });
    const { runId, done } = await service.startRun('child-sleep-program', {});
    process.stdout.write(JSON.stringify({ runId }) + '\\n');
    await done;
  `;

  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, MY_WORKSHOP_DATA_DIR: tmpRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const runId = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('子进程 10 秒内没报出 runId')), 10_000);
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const line = buffer.split('\n').find((item) => item.trim() !== '');
      if (line) {
        clearTimeout(timer);
        resolve(JSON.parse(line).runId);
      }
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`子进程提前退出，code=${code}`));
    });
  });

  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const cancelled = await service.cancelRun(runId);
  // 这个能力故意不接 signal（run: () => new Promise(() => {})）：跨进程取消只能发请求，
  // 不能靠杀 pid——那个 pid 可能是同时承载多条 run 的宿主进程。
  assert.equal(cancelled.cancelRequested, true);
  assert.equal(cancelled.cancelled, false);
  assert.equal(cancelled.status, 'cancelling');
  assert.match(cancelled.note ?? '', /inspect/);

  const marker = path.join(tmpRoot, 'runs', runId, 'logs', 'cancel.json');
  assert.ok(await fs.stat(marker).then(() => true).catch(() => false), '取消标记要写进 run 目录');
  // 宿主还在跑（没被我们杀掉）
  let exitTimer;
  const exitTimeout = new Promise((resolve) => {
    exitTimer = setTimeout(() => resolve({ code: 'timeout' }), 400);
  });
  const exitInfo = await Promise.race([exited, exitTimeout]);
  clearTimeout(exitTimer);
  assert.equal(exitInfo.code, 'timeout', '不合作的宿主进程不该被我们杀掉');

  // 测试收尾：自己关掉子进程，再让 recoverRuns 按 cancel.json 补成 cancelled
  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
  await service.recoverRuns();
  const inspected = await service.inspectRun(runId);
  assert.equal(inspected.state, 'cancelled');
  assert.equal(inspected.summary.reason, 'cancel-requested');
});

// 26
test('encode-text：与 decode-text 对称，文本往返字节一致', async () => {
  const { contract: encodeContract } = await import('../src/capabilities/encode-text.mjs');
  const { contract: decodeContract } = await import('../src/capabilities/decode-text.mjs');

  const encoded = await encodeContract.run({ text: '中文 abc\n第二行' });
  assert.equal(encoded.bytes, Buffer.byteLength('中文 abc\n第二行', 'utf8'));
  assert.equal(
    encoded.sha256,
    crypto.createHash('sha256').update(Buffer.from('中文 abc\n第二行', 'utf8')).digest('hex'),
  );

  const decoded = await decodeContract.run({ base64: encoded.base64 });
  assert.equal(decoded.text, '中文 abc\n第二行');
});

// 27
test('draft-text 端到端：draft 的 text 经 encode-text 落盘并交付，用量进 summary', async () => {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'fake-model',
          choices: [{ message: { role: 'assistant', content: '你好，世界。' } }],
          usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const saved = {
    url: process.env.MY_WORKSHOP_LLM_URL,
    key: process.env.MY_WORKSHOP_LLM_KEY,
    model: process.env.MY_WORKSHOP_LLM_MODEL,
  };
  process.env.MY_WORKSHOP_LLM_URL = `http://127.0.0.1:${port}/v1/chat/completions`;
  process.env.MY_WORKSHOP_LLM_KEY = 'test-key';
  process.env.MY_WORKSHOP_LLM_MODEL = 'fake-model';

  try {
    const { runId, done } = await service.startRun('draft-text', { materials: '写一句问候', to: 'draft.md' });
    const summary = await done;

    assert.equal(summary.status, 'succeeded');
    assert.deepEqual(summary.steps.map((step) => step.capability), ['draft', 'encode-text', 'write-file', 'promote-file']);
    assert.equal(summary.usage.total_tokens, 18);
    // 三个交接点的 sha256 必须一致：模型文本 → 编码 → 落盘 → 交付
    const hashes = summary.steps.slice(1).map((step) => step.output.sha256);
    assert.equal(new Set(hashes).size, 1);

    const delivered = path.join(tmpRoot, 'output', runId, 'draft.md');
    assert.equal(await fs.readFile(delivered, 'utf8'), '你好，世界。');
  } finally {
    server.close();
    if (saved.url === undefined) delete process.env.MY_WORKSHOP_LLM_URL;
    else process.env.MY_WORKSHOP_LLM_URL = saved.url;
    if (saved.key === undefined) delete process.env.MY_WORKSHOP_LLM_KEY;
    else process.env.MY_WORKSHOP_LLM_KEY = saved.key;
    if (saved.model === undefined) delete process.env.MY_WORKSHOP_LLM_MODEL;
    else process.env.MY_WORKSHOP_LLM_MODEL = saved.model;
  }
});

// 28
test('--workshop：一个工作区一个进程，数据落在 <工作区>/.agent-toolkit（新默认布局）', async () => {
  const { spawn } = await import('node:child_process');
  const root = path.resolve(import.meta.dirname, '..');
  const workshop = await scratch('ws-workshop-');
  // 车间根收紧后，read-file 只读车间与常用工作区；源文件放车间里。
  const source = path.join(workshop, 'in.txt');
  await fs.writeFile(source, 'workshop', 'utf8');
  await fs.mkdir(path.join(workshop, 'programs'), { recursive: true });

  const cli = spawn(
    process.execPath,
    [path.join(root, 'src', 'main.mjs'), '--workshop', workshop, 'run', 'copy-file', JSON.stringify({ from: source, to: 'out.txt' })],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stdout = '';
  let stderr = '';
  cli.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  cli.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const code = await new Promise((resolve) => cli.once('exit', resolve));
  assert.equal(code, 0, stderr);

  const payload = JSON.parse(stdout);
  assert.equal(payload.summary.status, 'succeeded');
  assert.equal(await fs.realpath(payload.summary.workshopRoot), await fs.realpath(workshop));

  // 数据根确实在工作区里（新目录 .agent-toolkit），而不是工具箱的 data/
  const staged = path.join(workshop, '.agent-toolkit', 'runs', payload.summary.runId, 'staging', 'out.txt');
  assert.equal(await fs.readFile(staged, 'utf8'), 'workshop');
});

// 29
test('内联程序：运行时提交 steps 就能跑，程序本身存进 run 目录', async () => {
  const sourceDir = await scratch('ws-src-');
  const source = path.join(sourceDir, 'in.txt');
  await fs.writeFile(source, 'inline', 'utf8');

  const steps = [
    { id: 'read', capability: 'read-file', input: { path: '$input.from' } },
    { id: 'write', capability: 'write-file', input: { path: '$input.to', base64: '$steps.read.output.base64' } },
  ];

  const { runId, done } = await service.startRun({ id: 'adhoc-copy', steps }, { from: source, to: 'x.txt' });
  const summary = await done;
  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.programId, 'adhoc-copy');

  // 程序留档：事后必须能说清这份结果是谁产出的
  const kept = JSON.parse(await fs.readFile(path.join(tmpRoot, 'runs', runId, 'program.json'), 'utf8'));
  assert.equal(kept.id, 'adhoc-copy');
  assert.equal(kept.steps.length, 2);
  assert.equal(kept.steps[1].capability, 'write-file');

  const staged = path.join(tmpRoot, 'runs', runId, 'staging', 'x.txt');
  assert.equal(await fs.readFile(staged, 'utf8'), 'inline');
});

// 30
test('内联程序不合格：未知能力 / 重复步骤 id / 空 steps 在起跑前就拒绝，不建 run 目录', async () => {
  const before = (await fs.readdir(path.join(tmpRoot, 'runs'))).length;

  await assert.rejects(
    service.startRun({ steps: [{ id: 'x', capability: 'no-such-cap', input: {} }] }, {}),
    /UNKNOWN_CAPABILITY:no-such-cap/,
  );
  await assert.rejects(
    service.startRun(
      {
        steps: [
          { id: 'a', capability: 'decode-text', input: { base64: '' } },
          { id: 'a', capability: 'decode-text', input: { base64: '' } },
        ],
      },
      {},
    ),
    /PROGRAM_INVALID:.*步骤 id 重复/,
  );
  await assert.rejects(service.startRun({ steps: [] }, {}), /PROGRAM_INVALID/);

  const after = (await fs.readdir(path.join(tmpRoot, 'runs'))).length;
  assert.equal(after, before);
});

// 31
test('统一 Capability Registry：单表、provider 分类、规范 ID + 旧 ID 别名都可查', () => {
  const caps = service.describeCapabilities();
  const ids = caps.map((item) => item.id);
  // 规范 ID 是领域化命名；旧 ID 仍在 legacyIds 里
  for (const canonical of ['generation.extract', 'generation.draft', 'generation.draw', 'generation.animate', 'generation.judge',
    'filesystem.read_file', 'filesystem.write_file', 'text.decode', 'data.verify', 'document.extract']) {
    assert.ok(ids.includes(canonical), `${canonical} 应在统一能力表里`);
  }
  // 旧 ID 不再是注册键，但能通过别名解析到同一个规范合同
  assert.equal(ids.includes('draft'), false);
  const draft = service.describeOne('draft', 'full');
  assert.equal(draft.id, 'generation.draft');
  assert.ok(draft.legacyIds.includes('draft'));
  assert.equal(draft.provider.type, 'llm');
  assert.ok(Array.isArray(draft.effects) && draft.effects.includes('model.inference'));
  assert.ok(['direct', 'workflow', 'internal'].includes(draft.exposure));

  const read = service.describeOne('read-file', 'full');
  assert.equal(read.id, 'filesystem.read_file');
  assert.equal(read.provider.type, 'native');
  assert.ok(read.effects.includes('filesystem.read'));
  assert.equal(read.writeScope, 'none');
  assert.equal(read.idempotency, 'idempotent');

  // 旧视图（functions / builtins）仍可用，但只是一张表的派生过滤
  const all = service.describeAll('summary');
  assert.equal(all.functions.length, 5);
  assert.ok(all.functions.some((item) => item.id === 'draft'));
  assert.ok(all.builtins.some((item) => item.id === 'read-file'));
  assert.equal(all.builtins.some((item) => item.id === 'draft'), false);
  assert.ok(all.capabilities.every((item) => item.provider && typeof item.provider.type === 'string'));

  // LLM 能力合同保留原 schema
  const capsFull = service.describeCapabilities();
  const llm = capsFull.find((item) => item.id === 'generation.draft');
  assert.equal(llm.inputSchema.properties.materials.type, 'string');
  assert.equal(llm.outputSchema.properties.usage.type, 'object');
  const write = service.describeBuiltins().find((item) => item.id === 'filesystem.write_file');
  assert.ok(write);
  assert.equal(write.inputSchema.required.includes('base64'), true);
});

// 32
test('模型配置走文件：MY_WORKSHOP_CONFIG 指定的文件生效，环境变量逐项覆盖', async () => {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      bodies.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'from-file',
          choices: [{ message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const configDir = await scratch('ws-config-');
  const configFile = path.join(configDir, 'config.json');
  await fs.writeFile(
    configFile,
    JSON.stringify({ llm: { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'file-model', key: 'file-key' } }),
    'utf8',
  );

  const saved = {
    config: process.env.MY_WORKSHOP_CONFIG,
    model: process.env.MY_WORKSHOP_LLM_MODEL,
    url: process.env.MY_WORKSHOP_LLM_URL,
  };
  process.env.MY_WORKSHOP_CONFIG = configFile;
  delete process.env.MY_WORKSHOP_LLM_MODEL;
  delete process.env.MY_WORKSHOP_LLM_URL;

  try {
    const first = await complete({ system: '测试', user: '一' });
    assert.equal(first.text, 'ok');
    assert.equal(bodies[0].model, 'file-model');

    // 环境变量覆盖文件里的 model，但端点和密钥仍用文件的
    process.env.MY_WORKSHOP_LLM_MODEL = 'env-model';
    await complete({ system: '测试', user: '二' });
    assert.equal(bodies[1].model, 'env-model');
  } finally {
    server.close();
    if (saved.config === undefined) delete process.env.MY_WORKSHOP_CONFIG;
    else process.env.MY_WORKSHOP_CONFIG = saved.config;
    if (saved.model === undefined) delete process.env.MY_WORKSHOP_LLM_MODEL;
    else process.env.MY_WORKSHOP_LLM_MODEL = saved.model;
    if (saved.url === undefined) delete process.env.MY_WORKSHOP_LLM_URL;
    else process.env.MY_WORKSHOP_LLM_URL = saved.url;
  }
});

// 33
test('CLI run --program：从文件读一份程序直接跑，程序 id 与结果都回得来', async () => {
  const { spawn } = await import('node:child_process');
  const root = path.resolve(import.meta.dirname, '..');
  const sourceDir = await scratch('ws-src-');
  const source = path.join(sourceDir, 'in.txt');
  await fs.writeFile(source, 'cli', 'utf8');

  const programFile = path.join(await scratch('ws-program-'), 'program.json');
  await fs.writeFile(
    programFile,
    JSON.stringify({
      id: 'cli-adhoc',
      steps: [
        { id: 'read', capability: 'read-file', input: { path: '$input.from' } },
        { id: 'write', capability: 'write-file', input: { path: '$input.to', base64: '$steps.read.output.base64' } },
      ],
    }),
    'utf8',
  );

  const cli = spawn(
    process.execPath,
    [path.join(root, 'src', 'main.mjs'), 'run', '--program', programFile, JSON.stringify({ from: source, to: 'cli.txt' })],
    { env: { ...process.env, MY_WORKSHOP_DATA_DIR: tmpRoot }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  cli.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  cli.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const code = await new Promise((resolve) => cli.once('exit', resolve));

  assert.equal(code, 0, stderr);
  const payload = JSON.parse(stdout);
  assert.equal(payload.summary.programId, 'cli-adhoc');
  assert.equal(payload.summary.status, 'succeeded');
  assert.equal(payload.result.output.bytes, 3);
});
