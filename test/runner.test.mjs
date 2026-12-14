// runner / 能力合同 / 边界 / 校验 / 取消 的测试。全部用 mkdtemp 造临时目录，跑完删掉。
// 数据根目录也顶到临时目录：runner 读 MY_WORKSHOP_DATA_DIR（懒读，所以 before 里设就行）。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { registerCapability, registerProgram } from '../src/core/registry.mjs';
import { checkContext } from '../src/core/policy.mjs';
import { validate } from '../src/core/validate.mjs';
import { contract as writeFileContract } from '../src/capabilities/write-file.mjs';
import { contract as promoteFileContract } from '../src/capabilities/promote-file.mjs';
import { contract as decodeTextContract } from '../src/capabilities/decode-text.mjs';
import * as service from '../src/core/service.mjs';

let tmpRoot;
const scratchDirs = [];

before(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-data-'));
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

function b64(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// 比较路径用真实路径：mkdtemp 拿到的是 8.3 短名，realpath 出来才是长名，两者指向同一个地方
async function realPath(target) {
  return fs.realpath(target);
}

async function assertSamePath(actual, expected) {
  assert.equal(await realPath(actual), await realPath(expected));
}

async function readEvents(runId) {
  const file = path.join(tmpRoot, 'runs', runId, 'logs', 'events.jsonl');
  const text = await fs.readFile(file, 'utf8');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
}

// 1
test('注册缺 boundary / 缺 reversible / 缺 writes / 缺 effect / boundary 越界的能力 → CAPABILITY_CONTRACT_MISSING', () => {
  assert.throws(
    () => registerCapability('no-boundary', { reversible: true, writes: false, effect: 'pure', run: async () => ({}) }),
    /CAPABILITY_CONTRACT_MISSING:boundary/,
  );
  assert.throws(
    () => registerCapability('no-reversible', { boundary: 'observe', writes: false, effect: 'pure', run: async () => ({}) }),
    /CAPABILITY_CONTRACT_MISSING:reversible/,
  );
  assert.throws(
    () => registerCapability('no-writes', { boundary: 'observe', reversible: true, effect: 'pure', run: async () => ({}) }),
    /CAPABILITY_CONTRACT_MISSING:writes/,
  );
  assert.throws(
    () => registerCapability('no-effect', { boundary: 'observe', reversible: true, writes: false, run: async () => ({}) }),
    /CAPABILITY_CONTRACT_MISSING:effect/,
  );
  assert.throws(
    () => registerCapability('bad-boundary', { boundary: 'destroy', reversible: true, writes: true, effect: 'fs', run: async () => ({}) }),
    /CAPABILITY_CONTRACT_MISSING:boundary=destroy/,
  );
  // 缺一样就不能入库
  assert.equal(service.listCapabilities().includes('no-boundary'), false);
  assert.equal(service.listCapabilities().includes('no-writes'), false);
});

// 2
test('跑不存在的程序 → UNKNOWN_PROGRAM', async () => {
  await assert.rejects(service.startRun('nope-not-here', {}), /UNKNOWN_PROGRAM:nope-not-here/);
});

// 3
test('write-file 往 staging 外的绝对路径写 → PATH_OUTSIDE_STAGING，且文件没被创建', async () => {
  const staging = await scratch('ws-staging-');
  const elsewhere = await scratch('ws-outside-');
  const target = path.join(elsewhere, 'escape.txt');

  await assert.rejects(
    writeFileContract.run({ path: target, base64: b64('hello') }, { stagingDir: staging, runDir: staging }),
    /PATH_OUTSIDE_STAGING/,
  );

  // 关键：不许先建文件再报错
  assert.equal(await exists(target), false);
});

// 4
// 反斜杠只在这两个平台上算分隔符；Linux 上它是合法文件名字符，这条不能按「越界」断言。
test('write-file 用 .. 加反斜杠越界 → PATH_OUTSIDE_STAGING，且文件没被创建', { skip: process.platform !== 'win32' && '反斜杠分隔符只在 Windows 上成立' }, async () => {
  const staging = await scratch('ws-staging-');
  const name = `travelled-${Date.now()}.txt`;
  // 三级的上级目录 + 混用分隔符
  const mixed = `${staging.replace(/\\/g, '/')}\\..\\..\\..\\${name}`;

  await assert.rejects(
    writeFileContract.run({ path: mixed, base64: b64('x') }, { stagingDir: staging, runDir: staging }),
    /PATH_OUTSIDE_STAGING/,
  );

  const resolved = path.resolve(staging, mixed);
  assert.equal(await exists(resolved), false);
  // 顺便确认它真的指到 staging 外面去了
  assert.equal(path.resolve(resolved).toLowerCase().startsWith(path.resolve(staging).toLowerCase() + path.sep), false);
});

// 5
test('staging 里指向界外的 junction → 写入被挡下，界外没有文件', async () => {
  const staging = await scratch('ws-staging-');
  const outside = await scratch('ws-junction-target-');
  const link = path.join(staging, 'escape');
  await fs.symlink(outside, link, 'junction');

  await assert.rejects(
    writeFileContract.run({ path: 'escape/through.txt', base64: b64('j') }, { stagingDir: staging, runDir: staging }),
    /PATH_OUTSIDE_STAGING/,
  );

  // 字面上像在 staging 里，实际落到界外，所以界外也不该有东西
  assert.equal(await exists(path.join(outside, 'through.txt')), false);
  assert.equal(await exists(path.join(staging, 'escape', 'through.txt')), false);
});

// 6
test('stagingDir 本身被换成 junction → 整体穿墙被挡下', async () => {
  const runDir = await scratch('ws-run-');
  const outside = await scratch('ws-junction-target-');
  const staging = path.join(runDir, 'staging');
  await fs.symlink(outside, staging, 'junction');

  await assert.rejects(
    writeFileContract.run({ path: 'real.txt', base64: b64('r') }, { stagingDir: staging, runDir }),
    /PATH_OUTSIDE_STAGING/,
  );

  assert.equal(await exists(path.join(outside, 'real.txt')), false);
});

// 7
test('正常路径（相对、绝对、带子目录）仍然写得进去', async () => {
  const staging = await scratch('ws-staging-');

  const relative = await writeFileContract.run({ path: 'a/b/plain.txt', base64: b64('ok') }, { stagingDir: staging, runDir: staging });
  assert.equal(await fs.readFile(relative.path, 'utf8'), 'ok');
  await assertSamePath(relative.path, path.join(staging, 'a', 'b', 'plain.txt'));

  const absolute = await writeFileContract.run({ path: path.join(staging, 'abs.txt'), base64: b64('abs') }, { stagingDir: staging, runDir: staging });
  assert.equal(await fs.readFile(absolute.path, 'utf8'), 'abs');

});

test('大小写不一致的路径也认（Windows 不区分大小写）', { skip: process.platform !== 'win32' && '大小写不敏感只在 Windows 上成立' }, async () => {
  const staging = await scratch('ws-staging-');
  const shouty = await writeFileContract.run(
    { path: path.join(staging, 'case.txt').toUpperCase(), base64: b64('c') },
    { stagingDir: staging, runDir: staging },
  );
  assert.equal(await fs.readFile(shouty.path, 'utf8'), 'c');
});

// 8
test('中间步骤失败 → 后续步骤标 skipped，seq 连续，run 标 failed', async () => {
  const missing = path.join(await scratch('ws-src-'), 'not-there.txt');

  const { runId, done } = await service.startRun('copy-file', { from: missing, to: 'copy.txt' });
  const summary = await done;

  assert.equal(summary.status, 'failed');
  assert.equal(summary.steps[0].status, 'failed');
  assert.match(summary.steps[0].error, /READ_FAILED/);
  // 没执行：状态只能是 skipped，不能是 succeeded / running
  assert.equal(summary.steps[1].status, 'skipped');

  const events = await readEvents(runId);
  // seq 从 1 开始严格 +1
  assert.deepEqual(
    events.map((event) => event.seq),
    events.map((_, index) => index + 1),
  );
  // write 从没进入 running/succeeded
  assert.equal(
    events.some((event) => event.stepId === 'write' && event.status === 'running'),
    false,
  );
  assert.equal(
    events.some((event) => event.stepId === 'write' && event.status === 'succeeded'),
    false,
  );
  // read 失败后写进事件里的错误要带出来
  const failure = events.find((event) => event.stepId === 'read' && event.status === 'failed');
  assert.ok(failure);
  assert.match(failure.error, /READ_FAILED/);
  // 以后一步是「跳过」事件收尾
  assert.equal(events.at(-1).stepId, 'write');
  assert.equal(events.at(-1).status, 'skipped');

  // staging 里确实没有落地文件
  const staging = path.join(tmpRoot, 'runs', runId, 'staging');
  assert.deepEqual(await fs.readdir(staging), []);
});

// 9
test('cancelRun 之后 run 状态是 cancelled，后面的步骤跳过', async () => {
  const calls = [];
  registerCapability('slow-cap', {
    boundary: 'observe',
    effect: 'pure',
    reversible: true,
    writes: false,
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: { type: 'object', required: ['ok'], additionalProperties: false, properties: { ok: { type: 'boolean' } } },
    run: async () => {
      calls.push('call');
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { ok: true };
    },
  });
  registerProgram('slow-program', { id: 'slow-program', title: '慢程序', version: '0.1.0' }, {
    steps: [
      { id: 'first', capability: 'slow-cap', input: {} },
      { id: 'second', capability: 'slow-cap', input: {} },
      { id: 'third', capability: 'slow-cap', input: {} },
    ],
  });

  const { runId, done } = await service.startRun('slow-program', {});
  const cancelled = await service.cancelRun(runId);
  const summary = await done;

  assert.equal(cancelled.cancelled, true);
  assert.equal(summary.status, 'cancelled');

  const statuses = summary.steps.map((step) => step.status);
  // 只能是「已经跑完的 succeeded」再接「因取消而没跑的 cancelled」
  const firstCancelled = statuses.indexOf('cancelled');
  assert.notEqual(firstCancelled, -1);
  statuses.forEach((status, index) => {
    assert.equal(status, index < firstCancelled ? 'succeeded' : 'cancelled');
  });
  // 取消不是失败，也不该混入 skipped（skipped 专指前面失败而被跳过）
  assert.equal(statuses.includes('failed'), false);
  assert.equal(statuses.includes('skipped'), false);
  assert.equal(statuses.at(-1), 'cancelled');
  // 取消可能在能力执行中途打断它：被 cancelled 的步骤「可能已经开跑」但没跑完，
  // 所以只保证 succeeded 的步骤一定真执行过，不保证 cancelled 的一定没开跑。
  assert.ok(calls.length >= statuses.filter((status) => status === 'succeeded').length);

  const inspected = await service.inspectRun(runId);
  assert.equal(inspected.state, 'cancelled');
  assert.equal(inspected.summary.status, 'cancelled');
  // 取消不是失败，步骤不该记 failed
  assert.equal(summary.steps.some((step) => step.status === 'failed'), false);
});

// 10
test('可重试错误：非 commit 只重试一次；commit 不重试（重复就是覆盖成品）', async () => {
  let flakyCalls = 0;
  registerCapability('flaky-cap', {
    boundary: 'transform',
    effect: 'pure',
    reversible: true,
    writes: false,
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: { type: 'object', required: ['calls'], additionalProperties: false, properties: { calls: { type: 'number' } } },
    run: async () => {
      flakyCalls += 1;
      if (flakyCalls === 1) {
        const err = new Error('FLAKY');
        err.retryable = true;
        throw err;
      }
      return { calls: flakyCalls };
    },
  });
  registerProgram('flaky-program', { id: 'flaky-program', title: '抖动程序', version: '0.1.0' }, {
    steps: [{ id: 'try', capability: 'flaky-cap', input: {} }],
  });

  const { runId, done } = await service.startRun('flaky-program', {});
  const summary = await done;
  assert.equal(summary.status, 'succeeded');
  assert.equal(flakyCalls, 2);
  assert.equal(summary.steps[0].output.calls, 2); // 只有第二次尝试的输出能留下来
  // 两次尝试各发一条 running
  const events = await readEvents(runId);
  assert.equal(events.filter((event) => event.status === 'running').length, 2);

  let commitCalls = 0;
  registerCapability('commit-cap', {
    boundary: 'commit',
    effect: 'fs',
    reversible: false,
    writes: true,
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: { type: 'object', additionalProperties: false, properties: {} },
    run: async () => {
      commitCalls += 1;
      const err = new Error('ONCE');
      err.retryable = true;
      throw err;
    },
  });
  registerProgram('commit-program', { id: 'commit-program', title: '不可重试程序', version: '0.1.0' }, {
    steps: [{ id: 'try', capability: 'commit-cap', input: {} }],
  });

  const second = await service.startRun('commit-program', {});
  const secondSummary = await second.done;
  assert.equal(commitCalls, 1);
  assert.equal(secondSummary.status, 'failed');
});

// 11
test('copy-file 端到端成功：字节与 sha256 前后一致，inspectRun / getResult 能读回输出', async () => {
  const sourceDir = await scratch('ws-src-');
  const source = path.join(sourceDir, 'source.txt');
  const payload = `第 1 步骨架 ${Date.now()}\n第二行\n`;
  await fs.writeFile(source, payload, 'utf8');

  const { runId, done } = await service.startRun('copy-file', { from: source, to: 'nested/copy.txt' });
  const summary = await done;

  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.steps.every((step) => step.status === 'succeeded'), true);
  assert.equal(summary.steps[0].output.sha256, summary.steps[1].output.sha256);

  const staged = path.join(tmpRoot, 'runs', runId, 'staging', 'nested', 'copy.txt');
  const stagedBuf = await fs.readFile(staged);
  assert.deepEqual(stagedBuf, Buffer.from(payload, 'utf8'));
  assert.equal(summary.steps[1].output.sha256, sha256(stagedBuf));

  const inspected = await service.inspectRun(runId);
  assert.equal(inspected.state, 'succeeded');
  assert.equal(inspected.live, false);

  const result = await service.getResult(runId);
  assert.equal(result.status, 'succeeded');
  await assertSamePath(result.output.path, staged);
  assert.equal(result.output.bytes, Buffer.byteLength(payload));

  // 失败的 run 从 getResult 拿错误
  const missing = path.join(sourceDir, 'absent.txt');
  const failing = await service.startRun('copy-file', { from: missing, to: 'x.txt' });
  const failedSummary = await failing.done;
  assert.equal(failedSummary.status, 'failed');
  const failedResult = await service.getResult(failing.runId);
  assert.equal(failedResult.status, 'failed');
  assert.match(failedResult.error, /READ_FAILED/);
});

// 12
// 修复的回归：引用打不中不能再静默丢字段（过去会变成 16 字节的 {{produce.text}} 或 6 字节乱码）
// 现在分两道：提交时静态查（步骤 id / 输出顶层字段），运行时只兜嵌套路径
 test('引用写错：提交时就拒绝，不烧掉前面的模型调用；嵌套路径运行时兜底', async () => {
  const sourceDir = await scratch('ws-src-');
  const source = path.join(sourceDir, 'source.txt');
  await fs.writeFile(source, 'hello-ref', 'utf8');

  // 字段名写错 → 提交阶段就报，且列出真实字段
  registerProgram('bad-field-program', { id: 'bad-field-program', title: '字段写错', version: '0.0.1' }, {
    steps: [
      { id: 'read', capability: 'read-file', input: { path: source } },
      { id: 'write', capability: 'write-file', input: { path: 'out.txt', base64: '$steps.read.output.nope' } },
    ],
  });
  await assert.rejects(service.startRun('bad-field-program', {}), /PROGRAM_REF_UNRESOLVED:steps\[1\]\.input\.base64/);
  await assert.rejects(service.startRun('bad-field-program', {}), /read \.output\.nope|read\.output\.nope/);

  registerProgram('bad-step-program', { id: 'bad-step-program', title: '步骤名写错', version: '0.0.1' }, {
    steps: [
      { id: 'read', capability: 'read-file', input: { path: source } },
      { id: 'write', capability: 'write-file', input: { path: 'out.txt', base64: '$steps.reed.output.base64' } },
    ],
  });
  await assert.rejects(service.startRun('bad-step-program', {}), /PROGRAM_REF_UNRESOLVED:steps\[1\]\.input\.base64/);
  await assert.rejects(service.startRun('bad-step-program', {}), /步骤 reed/);

  // 运行元数据（status / error）也不是可引用的数据
  registerProgram('meta-program', { id: 'meta-program', title: '拿元数据', version: '0.0.1' }, {
    steps: [
      { id: 'read', capability: 'read-file', input: { path: source } },
      { id: 'write', capability: 'write-file', input: { path: 'out.txt', base64: '$steps.read.status' } },
    ],
  });
  await assert.rejects(service.startRun('meta-program', {}), /只能引用 output/);

  // 嵌套路径（静态只查第一层）：base64.nope 在运行时取不到 → 仍要在运行时兜住
  registerProgram('nested-program', { id: 'nested-program', title: '嵌套路径', version: '0.0.1' }, {
    steps: [
      { id: 'read', capability: 'read-file', input: { path: source } },
      { id: 'write', capability: 'write-file', input: { path: 'out.txt', base64: '$steps.read.output.base64.nope' } },
    ],
  });
  const { runId, done } = await service.startRun('nested-program', {});
  const summary = await done;
  assert.equal(summary.status, 'failed');
  assert.equal(summary.steps[1].status, 'failed');
  assert.match(summary.steps[1].error, /REF_UNRESOLVED/);
  // 打不中就不该落任何文件
  assert.equal(await exists(path.join(tmpRoot, 'runs', runId, 'staging', 'out.txt')), false);
});

// 13
test('inspectRun 默认只给输出摘要，verbose:true 才给全文', async () => {
  const sourceDir = await scratch('ws-src-');
  const source = path.join(sourceDir, 'big.txt');
  const payload = 'A'.repeat(1000);
  await fs.writeFile(source, payload, 'utf8');

  registerProgram('big-read-program', { id: 'big-read-program', title: '大输出', version: '0.0.1' }, {
    steps: [{ id: 'read', capability: 'read-file', input: { path: source } }],
  });
  const { runId, done } = await service.startRun('big-read-program', {});
  await done;

  const lean = await service.inspectRun(runId);
  const leanBase64 = lean.summary.steps[0].output.base64;
  assert.equal(typeof leanBase64, 'string');
  assert.equal(leanBase64.length <= 201, true, `摘要里 base64 应该被截断，实际 ${leanBase64.length}`);
  assert.equal(lean.summary.steps[0].output.bytes, Buffer.byteLength(payload));

  const full = await service.inspectRun(runId, { verbose: true });
  assert.equal(full.summary.steps[0].output.base64, Buffer.from(payload, 'utf8').toString('base64'));
});

// 14
test('非 UTF-8 字节也能原样复制：字节与 sha256 一致', async () => {
  const sourceDir = await scratch('ws-bin-');
  const source = path.join(sourceDir, 'raw.bin');
  const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x41]);
  await fs.writeFile(source, bytes);

  const { runId, done } = await service.startRun('copy-file', { from: source, to: 'raw.bin' });
  const summary = await done;

  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.steps[0].output.bytes, bytes.length);
  assert.equal(summary.steps[0].output.sha256, summary.steps[1].output.sha256);
  assert.equal(summary.steps[0].output.sha256, sha256(bytes));

  const stagedBuf = await fs.readFile(path.join(tmpRoot, 'runs', runId, 'staging', 'raw.bin'));
  assert.deepEqual(stagedBuf, bytes);
});

// 15
test('decode-text：合法 UTF-8 出文本，非法字节抛 NOT_UTF8', async () => {
  const ok = await decodeTextContract.run({ base64: b64('中文 abc') });
  assert.equal(ok.text, '中文 abc');

  await assert.rejects(decodeTextContract.run({ base64: Buffer.from([0xff, 0xfe, 0x41]).toString('base64') }), /NOT_UTF8/);
});

// 14
test('输入少必填字段 → 调用前就 SCHEMA_INVALID', async () => {
  registerCapability('needs-field', {
    boundary: 'observe',
    effect: 'pure',
    reversible: true,
    writes: false,
    inputSchema: { type: 'object', required: ['need'], additionalProperties: false, properties: { need: { type: 'string' } } },
    outputSchema: { type: 'object', additionalProperties: false, properties: {} },
    run: async () => ({}),
  });
  registerProgram('needs-field-program', { id: 'needs-field-program', title: '缺字段程序', version: '0.1.0' }, {
    steps: [{ id: 'call', capability: 'needs-field', input: {} }],
  });

  const { done } = await service.startRun('needs-field-program', {});
  const summary = await done;
  assert.equal(summary.status, 'failed');
  assert.match(summary.steps[0].error, /SCHEMA_INVALID:\$\.need:必填字段缺失/);
});

// 15
test('输出多出字段（additionalProperties:false）→ 调用后 SCHEMA_INVALID', async () => {
  registerCapability('extra-output', {
    boundary: 'observe',
    effect: 'pure',
    reversible: true,
    writes: false,
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: { type: 'object', required: ['ok'], additionalProperties: false, properties: { ok: { type: 'boolean' } } },
    run: async () => ({ ok: true, extra: 1 }),
  });
  registerProgram('extra-output-program', { id: 'extra-output-program', title: '多输出程序', version: '0.1.0' }, {
    steps: [{ id: 'call', capability: 'extra-output', input: {} }],
  });

  const { done } = await service.startRun('extra-output-program', {});
  const summary = await done;
  assert.equal(summary.status, 'failed');
  assert.match(summary.steps[0].error, /SCHEMA_INVALID:\$\.extra:多余字段/);
});

// 16
test('boundary 与 writes 不一致 → BOUNDARY_VIOLATION；执行期缺目标目录也拦', () => {
  assert.throws(
    () => registerCapability('sneaky-observer', { boundary: 'observe', reversible: true, writes: true, effect: 'fs', run: async () => ({}) }),
    /BOUNDARY_VIOLATION:sneaky-observer:observe 不许写/,
  );
  assert.throws(
    () => registerCapability('shy-committer', { boundary: 'commit', reversible: true, writes: false, effect: 'fs', run: async () => ({}) }),
    /BOUNDARY_VIOLATION:shy-committer:commit 必须写/,
  );
  // commit 必然是文件效果，声明成 pure / net 都自相矛盾
  assert.throws(
    () => registerCapability('pure-committer', { boundary: 'commit', reversible: false, writes: true, effect: 'pure', run: async () => ({}) }),
    /BOUNDARY_VIOLATION:pure-committer:commit 的 effect 必须是 fs/,
  );
  // 写能力执行时拿不到该写的目录 → 直接拦
  assert.throws(() => checkContext('sneaky-observer', 'commit', true, { stagingDir: 'x' }), /BOUNDARY_VIOLATION:.*ctx 缺少 outputDir/);
  assert.throws(() => checkContext('shy', 'produce', true, {}), /BOUNDARY_VIOLATION:.*ctx 缺少 stagingDir/);
  assert.equal(service.listCapabilities().includes('sneaky-observer'), false);
});

// 17
test('promote-file：能进 output，写到 output 外被挡', async () => {
  const runDir = await scratch('ws-run-');
  const staging = path.join(runDir, 'staging');
  const outputDir = path.join(runDir, 'output');
  await fs.mkdir(staging, { recursive: true });
  await fs.mkdir(outputDir, { recursive: true });
  await fs.writeFile(path.join(staging, 'deliver.txt'), 'payload', 'utf8');

  const promoted = await promoteFileContract.run({ path: 'deliver.txt', name: 'public/deliver.txt' }, { stagingDir: staging, outputDir });
  assert.equal(await fs.readFile(promoted.path, 'utf8'), 'payload');
  await assertSamePath(promoted.path, path.join(outputDir, 'public', 'deliver.txt'));

  const outside = path.join(await scratch('ws-elsewhere-'), 'far.txt');
  await assert.rejects(promoteFileContract.run({ path: 'deliver.txt', name: outside }, { stagingDir: staging, outputDir }), /PATH_OUTSIDE_OUTPUT/);
  assert.equal(await exists(outside), false);

  // 来源不在 staging 里也要挡
  await assert.rejects(
    promoteFileContract.run({ path: outside, name: 'far.txt' }, { stagingDir: staging, outputDir }),
    /PATH_OUTSIDE_STAGING/,
  );
});

// 18
test('execute 崩了：原因写进 summary.crash，没跑的步骤标 skipped', async () => {
  const exploding = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('EXPLODE');
      },
      getOwnPropertyDescriptor() {
        return { enumerable: true, configurable: true };
      },
    },
  );
  registerProgram('crash-program', { id: 'crash-program', title: '崩程序', version: '0.1.0' }, {
    steps: [
      { id: 'boom', capability: 'decode-text', input: exploding },
      { id: 'after', capability: 'decode-text', input: {} },
    ],
  });

  const { runId, done } = await service.startRun('crash-program', {});
  const summary = await done;

  assert.equal(summary.status, 'failed');
  assert.match(summary.crash, /EXPLODE/);
  assert.equal(summary.steps[1].status, 'skipped');

  // 落盘的 summary.json 里也要有 crash 字段
  const onDisk = JSON.parse(await fs.readFile(path.join(tmpRoot, 'runs', runId, 'logs', 'summary.json'), 'utf8'));
  assert.match(onDisk.crash, /EXPLODE/);
});

// 19
test('validate 本身：类型 / 枚举 / 数值边界 / additionalProperties', () => {
  assert.throws(() => validate({ a: 1 }, { type: 'object', properties: { a: { type: 'string' } } }), /SCHEMA_INVALID:\$\.a:类型应为 string/);
  assert.throws(() => validate('x', { type: 'string', enum: ['a', 'b'] }), /SCHEMA_INVALID:\$:取值必须在/);
  assert.throws(() => validate(1, { type: 'number', minimum: 2 }), /SCHEMA_INVALID:\$:小于最小值 2/);
  assert.throws(() => validate(9, { type: 'number', maximum: 3 }), /SCHEMA_INVALID:\$:大于最大值 3/);
  assert.throws(() => validate({ a: 1, b: 2 }, { type: 'object', additionalProperties: false, properties: { a: { type: 'number' } } }), /SCHEMA_INVALID:\$\.b:多余字段/);
  assert.equal(validate({ a: 1 }, { type: 'object', required: ['a'], properties: { a: { type: 'number' } } }).a, 1);
});

// 16
test('提交时就校验引用：步骤不存在 / 字段不存在 / 拿运行元数据，都不开 run', async () => {
  const sourceDir = await scratch('ws-src-');
  const source = path.join(sourceDir, 'a.txt');
  await fs.writeFile(source, 'ref-check', 'utf8');
  const runsBefore = (await fs.readdir(path.join(tmpRoot, 'runs')).catch(() => [])).length;

  // 步骤名写错
  await assert.rejects(
    service.startRun({
      id: 'bad-step-inline',
      steps: [
        { id: 'read', capability: 'read-file', input: { path: source } },
        { id: 'write', capability: 'write-file', input: { path: 'x.txt', base64: '$steps.reed.output.base64' } },
      ],
    }, {}),
    /PROGRAM_REF_UNRESOLVED:steps\[1\]\.input\.base64 引用了步骤 reed/,
  );

  // 字段名写错：错误里要列出这个能力真正的输出字段
  await assert.rejects(
    service.startRun({
      id: 'bad-field-inline',
      steps: [
        { id: 'read', capability: 'read-file', input: { path: source } },
        { id: 'write', capability: 'write-file', input: { path: 'x.txt', base64: '$steps.read.output.svg' } },
      ],
    }, {}),
    /PROGRAM_REF_UNRESOLVED:steps\[1\]\.input\.base64 引用了 read\.output\.svg，但 read 的输出只有：base64、bytes、sha256/,
  );

  // 引用运行元数据
  await assert.rejects(
    service.startRun({
      id: 'meta-inline',
      steps: [
        { id: 'read', capability: 'read-file', input: { path: source } },
        { id: 'write', capability: 'write-file', input: { path: 'x.txt', base64: '$steps.read.status' } },
      ],
    }, {}),
    /PROGRAM_REF_UNRESOLVED:steps\[1\]\.input\.base64 只能引用 output/,
  );

  // 校验发生在分配 runId 之前：不应该多出 run 目录
  const runsAfter = (await fs.readdir(path.join(tmpRoot, 'runs')).catch(() => [])).length;
  assert.equal(runsAfter, runsBefore);

  // 合法引用照常能跑（copy-file 是文件程序，引用都成立）
  const { done } = await service.startRun('copy-file', { from: source, to: 'ok.txt' });
  const summary = await done;
  assert.equal(summary.status, 'succeeded');
});
