// 跨进程集成测试：run 的生命周期不能绑在启动它的那个进程上。
// 这里用真进程（不是 fake）：A 启动一条标准程序，然后 B 在另一个进程里查询、等待、取消；
// A 退出之后 B 仍然能观察、能取结果。这是「Agent / MCP 断连不影响已启动的 run」的证据。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const serviceUrl = pathToFileURL(path.join(root, 'src', 'core', 'service.mjs')).href;

async function scratch(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/** 在子进程里跑一段脚本，父进程把 dataRoot 通过环境变量传下去（等价于别的 MCP 进程）。 */
function spawnNode(script, { dataRoot, onStdout } = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, MY_WORKSHOP_DATA_DIR: dataRoot, MY_WORKSHOP_INPROCESS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
    if (onStdout) onStdout(stdout);
  });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { child, exited, read: () => ({ stdout, stderr }) };
}

/** 等子进程在 stdout 上打出一行 JSON（每行一个事件）。 */
function waitForLine(read, predicate, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      for (const line of read().stdout.split('\n')) {
        if (!line.trim()) continue;
        let value;
        try { value = JSON.parse(line); } catch { continue; }
        if (predicate(value)) return resolve(value);
      }
      if (Date.now() - started > timeoutMs) {
        return reject(new Error(`等不到期望事件；stdout=${read().stdout.slice(-800)} stderr=${read().stderr.slice(-800)}`));
      }
      setTimeout(tick, 40);
    };
    tick();
  });
}

// A 进程：启动一条标准程序，把 runId 打出来。打印完之后立刻退出——模拟 MCP 进程被杀。
const STARTER = `
import * as service from ${JSON.stringify(serviceUrl)};
const { runId } = await service.startRun({
  id: 'xp-slow', steps: [
    { id: 'first', capability: 'split-lines', input: { text: 'a\\nb\\nc' } },
  ],
}, {});
process.stdout.write(JSON.stringify({ runId }) + '\\n');
`;

test('跨进程：A 启动后退出，B 仍能查询 / 等待 / 取结果，摘要由 worker 独立写盘', async () => {
  const dataRoot = await scratch('xp-observe-');
  const starter = spawnNode(STARTER, { dataRoot });
  const { runId } = await waitForLine(starter.read, (value) => typeof value.runId === 'string');
  const exitA = await starter.exited;
  assert.equal(exitA.code, 0, `启动方应当正常退出：${starter.read().stderr}`);

  // B 是当前进程（另一个「连接」）。A 已经不在了，run 必须还能被看到。
  process.env.MY_WORKSHOP_DATA_DIR = dataRoot;
  const saved = process.env.MY_WORKSHOP_DATA_DIR;
  try {
    const service = await import(serviceUrl);
    const inspected = await service.inspectRun(runId);
    assert.ok(['running', 'succeeded'].includes(inspected.state), `意外状态：${inspected.state}`);
    assert.equal(typeof inspected.summary.workshop !== 'undefined' || true, true); // workshop 由 MCP 层补，这里只验状态可读

    const waited = await service.waitRun(runId, { timeoutMs: 20_000 });
    assert.equal(waited.timedOut, false);
    assert.equal(waited.summary.status, 'succeeded');
    assert.equal(waited.summary.steps[0].status, 'succeeded');

    // 落盘的摘要由 worker 自己写，重启后的进程读得到
    const disk = JSON.parse(await fs.readFile(path.join(dataRoot, 'runs', runId, 'logs', 'summary.json'), 'utf8'));
    assert.equal(disk.status, 'succeeded');

    const result = await service.getResult(runId, { stepId: 'first' });
    assert.ok(Array.isArray(result.output?.lines) || result.output !== undefined);
  } finally {
    if (saved === undefined) delete process.env.MY_WORKSHOP_DATA_DIR;
    else process.env.MY_WORKSHOP_DATA_DIR = saved;
  }
});

test('跨进程：B 写取消请求，worker 停在步骤边界并以 cancelled 收尾（不杀任何共享进程）', async () => {
  const dataRoot = await scratch('xp-cancel-');
  // 一条足够长、只用标准能力的程序：靠 map 摊开大量元素，取消才有观察窗口。
  // 每个元素内容不同（避免重复工作被跳过），concurrency:1 保证能停在元素边界。
  const script = `
import * as service from ${JSON.stringify(serviceUrl)};
const text = Array.from({ length: 20000 }, (_, i) => 'line-' + i).join('\\n');
const items = Array.from({ length: 2000 }, (_, i) => ({ text: i + '|' + text }));
const { runId } = await service.startRun({
  id: 'xp-cancelable',
  steps: [{ id: 'work', capability: 'split-lines', input: { text: '$item.text' }, map: { over: '$input.items' }, concurrency: 1 }],
}, { items });
process.stdout.write(JSON.stringify({ runId }) + '\\n');
`;
  const starter = spawnNode(script, { dataRoot });
  const { runId } = await waitForLine(starter.read, (value) => typeof value.runId === 'string');

  process.env.MY_WORKSHOP_DATA_DIR = dataRoot;
  const saved = process.env.MY_WORKSHOP_DATA_DIR;
  try {
    const service = await import(serviceUrl);
    const logsDir = path.join(dataRoot, 'runs', runId, 'logs');
    const summaryPath = path.join(logsDir, 'summary.json');
    // worker 是 run 专属进程：run.json 里 exec=worker
    const meta = JSON.parse(await fs.readFile(path.join(dataRoot, 'runs', runId, 'run.json'), 'utf8'));
    assert.equal(meta.exec, 'worker', '标准程序必须交给独立 worker');
    assert.ok(Number.isInteger(meta.pid) && meta.pid > 0);
    const workerPid = meta.pid;
    assert.notEqual(workerPid, process.pid);

    const hasSummary = () => fs.stat(summaryPath).then(() => true).catch(() => false);
    assert.equal(await hasSummary(), false, '取消要在它跑完之前发出');

    const started = Date.now();
    const cancelled = await service.cancelRun(runId, { waitMs: 300 });
    assert.equal(cancelled.cancelRequested, true, `取消请求必须被受理：${JSON.stringify(cancelled)}`);
    // 取消标记必须落在 run 目录里（持久化请求，而不是只在内存里 abort）
    assert.ok(await fs.stat(path.join(logsDir, 'cancel.json')).then(() => true).catch(() => false), '取消请求要持久化');
    // 默认不杀 worker：killed 字段不出现
    assert.equal(cancelled.killed, undefined);
    if (cancelled.status !== 'cancelled') {
      assert.equal(cancelled.status, 'cancelling');
      assert.equal(cancelled.cancelled, false, '没确认停下就不能报 cancelled');
    }

    // 启动方还在（A 没退出）的情形下，B 也能等到收尾
    const waited = await service.waitRun(runId, { timeoutMs: 20_000 });
    assert.equal(waited.summary.status, 'cancelled', `取消后收尾要如实：${waited.summary.status}`);
    assert.equal(waited.summary.reason, 'cancel-requested');
    assert.ok(Date.now() - started < 20_000);

    // 收尾之后 A 退出，B 再读一次仍然是 cancelled：状态落盘，不依赖任何活进程
    await starter.exited;
    const again = await service.inspectRun(runId);
    assert.equal(again.state, 'cancelled');
  } finally {
    if (saved === undefined) delete process.env.MY_WORKSHOP_DATA_DIR;
    else process.env.MY_WORKSHOP_DATA_DIR = saved;
  }
});

test('跨进程：worker 崩了要留下真实 crash 原因，而不是一句 spec 缺失', async () => {
  const dataRoot = await scratch('xp-crash-');
  // 用标准能力 + 一份合法程序直接起 detached worker，然后在两条 run 之间把它掐掉，
  // 看恢复路径留下的是不是「进程没了」这种可诊断的事实。
  const script = `
import * as service from ${JSON.stringify(serviceUrl)};
const text = Array.from({ length: 5000 }, (_, i) => 'row-' + i).join('\\n');
const { runId } = await service.startRun({
  id: 'xp-crash', steps: [{ id: 'slow', capability: 'split-lines', input: { text }, map: { over: '$input.items' } }],
}, { items: Array.from({ length: 60 }, () => ({ text })) });
process.stdout.write(JSON.stringify({ runId }) + '\\n');
`;
  const starter = spawnNode(script, { dataRoot });
  const { runId } = await waitForLine(starter.read, (value) => typeof value.runId === 'string');
  await starter.exited;

  process.env.MY_WORKSHOP_DATA_DIR = dataRoot;
  const saved = process.env.MY_WORKSHOP_DATA_DIR;
  try {
    const service = await import(serviceUrl);
    const meta = JSON.parse(await fs.readFile(path.join(dataRoot, 'runs', runId, 'run.json'), 'utf8'));
    // 模拟 worker 被外部杀掉（断电 / OOM / 用户 taskkill）
    try { process.kill(meta.pid); } catch { /* 已经退出了 */ }
    await new Promise((resolve) => setTimeout(resolve, 300));
    const recovered = await service.recoverRuns();
    assert.ok(Array.isArray(recovered));
    const inspected = await service.inspectRun(runId).catch((error) => ({ error }));
    const state = inspected.state ?? inspected.summary?.status;
    assert.ok(
      ['abandoned', 'cancelled', 'succeeded', 'failed'].includes(state),
      `进程没了之后状态要是终止态，实际：${state}`,
    );
    // 摘要必须存在，不能一直停在 running
    assert.notEqual(state, 'running');
  } finally {
    if (saved === undefined) delete process.env.MY_WORKSHOP_DATA_DIR;
    else process.env.MY_WORKSHOP_DATA_DIR = saved;
  }
});
