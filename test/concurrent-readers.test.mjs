// 多个进程同时读同一个 run：面板（直接调 service）与 MCP（stdio）并行观察，
// 结果必须一致、互不干扰，也不能因为别人在读就卡住 worker。
// 这是「面板与 MCP 两个进程可以同时读取同一个 run」的可执行证据。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const serviceUrl = pathToFileURL(path.join(root, 'src', 'core', 'service.mjs')).href;
const mcpEntry = path.join(root, 'src', 'mcp.mjs');

let dataRoot;
let workshopDir;

before(async () => {
  workshopDir = await fs.mkdtemp(path.join(os.tmpdir(), 'readers-ws-'));
  // 车间型 MCP（--workshop）固定把数据根放在 <车间>/.my-workshop，面板与 starter 都必须用同一个，
  // 否则「同一个 run」其实是两份不同的数据根——那才是真的串读到别人的 run。
  dataRoot = path.join(workshopDir, '.my-workshop');
  await fs.mkdir(dataRoot, { recursive: true });
});

after(async () => {
  await fs.rm(dataRoot, { recursive: true, force: true }).catch(() => {});
  await fs.rm(workshopDir, { recursive: true, force: true }).catch(() => {});
});

/** MCP stdio 客户端（换行分帧 JSON-RPC），只做 initialize / tools/call。 */
function mcpClient(owner) {
  const child = spawn(process.execPath, [mcpEntry, '--workshop', workshopDir], {
    env: { ...process.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const waiter = pending.get(message.id);
      if (waiter) { pending.delete(message.id); waiter(message); }
    }
  });
  let nextId = 1;
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`${owner} 调用超时：${method}`)), 60_000);
    pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    child,
    async start() {
      await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: owner } });
      await request('tools/list', {});
    },
    async call(name, args) {
      const reply = await request('tools/call', { name, arguments: args ?? {} });
      if (reply.error) throw new Error(`${owner} ${name} → ${JSON.stringify(reply.error)}`);
      // 工具级错误走 result.isError，不当成正常数据
      if (reply.result?.isError) throw new Error(`${owner} ${name} → ${String(reply.result?.content?.[0]?.text ?? '').slice(0, 300)}`);
      const text = reply.result?.content?.[0]?.text ?? '';
      try { return JSON.parse(text); } catch { return text; }
    },
    stop() {
      return new Promise((resolve) => {
        child.once('exit', resolve);
        child.stdin.end();
        setTimeout(() => { try { child.kill(); } catch { /* 已退 */ } }, 2000).unref?.();
      });
    },
  };
}

test('面板进程与 MCP 进程同时读同一个 run：状态一致、都能看到 map 进度', async () => {
  // 1) 起一条足够长的标准工序（走 detached worker，两个读者都不是它的宿主）
  const starter = spawn(process.execPath, ['--input-type=module', '-e', `
import * as service from ${JSON.stringify(serviceUrl)};
const text = Array.from({ length: 4000 }, (_, i) => 'row-' + i).join('\\n');
const items = Array.from({ length: 400 }, (_, i) => ({ text: i + '|' + text }));
const { runId } = await service.startRun({
  id: 'readers-long',
  steps: [{ id: 'many', capability: 'split-lines', input: { text: '$item.text' }, map: { over: '$input.items' }, concurrency: 1 }],
}, { items });
process.stdout.write(JSON.stringify({ runId }) + '\\n');
`], {
    env: { ...process.env, MY_WORKSHOP_DATA_DIR: dataRoot, MY_WORKSHOP_WORKSHOP_DIR: workshopDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const runId = await new Promise((resolve, reject) => {
    let out = '';
    starter.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      const line = out.split('\n').find((item) => item.trim() !== '');
      if (line) resolve(JSON.parse(line).runId);
    });
    starter.once('exit', (code) => {
      if (!out.trim()) reject(new Error(`启动进程没给出 runId，code=${code}`));
    });
  });
  await new Promise((resolve) => starter.once('exit', resolve));

  process.env.MY_WORKSHOP_DATA_DIR = dataRoot;
  process.env.MY_WORKSHOP_WORKSHOP_DIR = workshopDir;
  const panel = await import(serviceUrl);
  const mcp = mcpClient('reader-mcp');
  try {
    await mcp.start();
    // 2) 两路同时反复读：面板走 service，MCP 走 stdio
    const reads = await Promise.all([
      (async () => {
        const seen = [];
        for (let index = 0; index < 6; index += 1) {
          const state = await panel.inspectRun(runId);
          seen.push({ state: state.state, mapped: state.summary.steps[0]?.mapped === true });
          const list = await panel.listRuns(20);
          assert.ok(list.runs.some((item) => item.runId === runId), '面板总览里要有这条 run');
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        return seen;
      })(),
      (async () => {
        const seen = [];
        for (let index = 0; index < 6; index += 1) {
          const state = await mcp.call('inspect', { runId });
          seen.push({ state: state.state, mapped: state.summary.steps[0]?.mapped === true });
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        return seen;
      })(),
    ]);
    // 3) 两边都只看到合法状态，从未出现 UNKNOWN_RUN（读盘路径没被对方搅乱）
    for (const seen of reads) {
      for (const item of seen) {
        assert.ok(['running', 'succeeded'].includes(item.state), `意外状态 ${item.state}`);
      }
      assert.ok(seen.some((item) => item.mapped === true), '两个读者都要能看到 map 进度');
    }
    // 4) 最终状态一致
    const waited = await mcp.call('wait', { runId, timeoutMs: 60_000 });
    assert.equal(waited.summary.status, 'succeeded');
    const finalPanel = await panel.inspectRun(runId);
    assert.equal(finalPanel.state, waited.summary.status);
  } finally {
    await mcp.stop();
  }
});
