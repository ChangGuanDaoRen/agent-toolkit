// MCP 合同：validate_program 不产生副作用、通知不回包、错误结构化、result 能只取某一步。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function startMcp() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-mcp-'));
  dirs.push(root);
  const data = path.join(root, 'data');
  const programs = path.join(root, 'programs');
  await fs.mkdir(programs, { recursive: true });
  const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'mcp.mjs')], {
    env: { ...process.env, MY_WORKSHOP_DATA_DIR: data, MY_WORKSHOP_PROGRAMS_DIR: programs },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = [];
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const parts = buffer.split('\n');
    buffer = parts.pop() ?? '';
    for (const part of parts) if (part.trim() !== '') lines.push(JSON.parse(part));
  });
  const request = (message) => new Promise((resolve, reject) => {
    const before = lines.length;
    const timer = setTimeout(() => reject(new Error(`MCP 没有回包：${JSON.stringify(message).slice(0, 80)}`)), 20000);
    const tick = setInterval(() => {
      if (lines.length <= before) return;
      clearInterval(tick);
      clearTimeout(timer);
      resolve(lines[lines.length - 1]);
    }, 10);
    child.stdin.write(`${JSON.stringify(message)}\n`);
  });
  const notify = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const init = await request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'agent-toolkit-test', version: '1' } } });
  return { child, data, request, notify, lines, init };
}

test('validate_program：只编译不执行、不建 run；内联与按 id 都支持；错误结构化', async () => {
  const mcp = await startMcp();
  try {
    assert.match(mcp.init.result.instructions, /agent-toolkit/);
    assert.match(mcp.init.result.instructions, /Workflow/);
    assert.match(mcp.init.result.instructions, /不支持/);
    assert.equal(mcp.init.result.serverInfo.name, 'agent-toolkit');
    const ok = await mcp.request({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'validate_program', arguments: { steps: [
        { id: 'r', capability: 'read-file', input: { path: '$input.from' } },
        { id: 'w', capability: 'write-file', input: { path: '$input.to', base64: '$steps.r.output.base64' } },
      ] } },
    });
    const valid = JSON.parse(ok.result.content[0].text);
    assert.equal(valid.ok, true);
    assert.deepEqual(valid.inputs.sort(), ['from', 'to']);
    assert.equal(valid.stepCount, 2);
    assert.equal(valid.effects.fs, 2);

    const bad = await mcp.request({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'validate_program', arguments: { steps: [{ id: 'x', capability: 'nope', input: {} }] } },
    });
    assert.equal(bad.result.isError, true);
    const payload = JSON.parse(bad.result.content[0].text);
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, 'UNKNOWN_CAPABILITY');
    assert.ok(payload.error.hint);
    assert.equal(typeof payload.error.retryable, 'boolean');

    // 全程没有建 runs 目录
    const runsExists = await fs.stat(path.join(mcp.data, 'runs')).then(() => true).catch(() => false);
    assert.equal(runsExists, false, 'validate_program 不能产生 run 目录');
  } finally {
    mcp.child.kill();
  }
});

test('通知不回包；result 能只取指定步骤', async () => {
  const mcp = await startMcp();
  try {
    const before = mcp.lines.length;
    mcp.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    mcp.notify({ jsonrpc: '2.0', method: 'tools/list' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(mcp.lines.length, before, '没有 id 的通知不许回 JSON-RPC response');

    await fs.mkdir(mcp.data, { recursive: true });
    const file = path.join(mcp.data, 'input.txt');
    await fs.writeFile(file, '附件正文', 'utf8');
    const started = await mcp.request({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'run_inline', arguments: {
        steps: [
          { id: 'r', capability: 'read-file', input: { path: file } },
          { id: 'd', capability: 'decode-text', input: { base64: '$steps.r.output.base64' } },
        ],
        waitMs: 5000,
      } },
    });
    const receipt = JSON.parse(started.result.content[0].text);
    const runId = receipt.summary?.runId ?? receipt.runId;
    assert.ok(runId);
    const byStep = await mcp.request({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'result', arguments: { runId, stepId: 'd' } },
    });
    const picked = JSON.parse(byStep.result.content[0].text);
    assert.equal(picked.stepId, 'd');
    assert.equal(picked.output.text, '附件正文');

    // wait：不靠 inspect 轮询也能等到结束（这里已经结束，应立即返回）
    const waited = await mcp.request({
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'wait', arguments: { runId, timeoutMs: 5000 } },
    });
    const result = JSON.parse(waited.result.content[0].text);
    assert.equal(result.timedOut, false);
    assert.equal(result.summary.status, 'succeeded');
  } finally {
    mcp.child.kill();
  }
});
