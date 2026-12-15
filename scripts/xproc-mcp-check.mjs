// 真实 MCP 进程验证（不进 npm test，手工跑）：MCP A 启动 run 后就退出，
// 新开的 MCP B 能不能找回这条 run、等到结果、取产物。
// 用法：node scripts/xproc-mcp-check.mjs
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MCP = path.join(ROOT, 'src', 'mcp.mjs');

function startMcp(workshopDir) {
  const child = spawn(process.execPath, [MCP, '--workshop', workshopDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffer = '';
  let stderrBuf = '';
  child.stderr.on('data', (chunk) => { stderrBuf += chunk; });
  child.on('exit', (code, signal) => {
    if (code !== 0 || stderrBuf.trim() !== '') console.error(`[mcp ${child.pid}] exit code=${code} signal=${signal} stderr=${stderrBuf.slice(-300)}`);
  });
  child.stdin.on('error', () => { /* 子进程已退出时的写入错误：由调用超时/退出流程处理 */ });
  const pending = new Map();
  const events = [];
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      events.push(message);
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        waiter(message);
      }
    }
  });
  let nextId = 1;
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`MCP 调用超时：${method}`)), 90_000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`);
  };
  const handshake = async (clientName) => {
    await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: clientName, version: '1' } });
    notify('notifications/initialized');
  };
  const tool = async (name, args = {}) => {
    const reply = await call('tools/call', { name, arguments: args });
    if (reply.error) throw new Error(`${name} → ${JSON.stringify(reply.error)}`);
    const text = reply.result?.content?.[0]?.text ?? '';
    try { return JSON.parse(text); } catch { return text; }
  };
  const stop = () => new Promise((resolve) => {
    child.once('exit', resolve);
    child.stdin.end();
    setTimeout(() => { try { child.kill(); } catch { /* 已退 */ } }, 3000).unref?.();
  });
  return { child, call, notify, handshake, tool, stop };
}

const workshopDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xproc-ws-'));
await fs.mkdir(path.join(workshopDir, 'programs'), { recursive: true });
const report = [];
const note = (ok, label, extra = '') => {
  report.push(`${ok ? '通过' : '失败'}  ${label}${extra ? `：${extra}` : ''}`);
  return ok;
};

// --- A：启动一条会跑一会儿的只读工作流，拿到 runId 后立刻退出
const a = startMcp(workshopDir);
await a.handshake('xproc-a');
await a.call('tools/list', {});
const lines = Array.from({ length: 3000 }, (_, i) => `第${i}行`).join('\n');
// map 摊开足够多元素，让 A 退出时它一定还在跑（证明「A 退出不影响已启动的 run」）
const bulk = Array.from({ length: 600 }, (_, i) => ({ text: `${i}|${lines}` }));
const started2 = await a.tool('run_inline', {
  id: 'xproc-mcp',
  waitMs: 0,
  steps: [{ id: 'many', capability: 'split-lines', input: { text: '$item.text' }, map: { over: '$input.items' }, concurrency: 1 }],
  input: { items: bulk },
});
const beforeExit = await a.tool('inspect', { runId: started2.runId });
note(beforeExit.state === 'running', 'A 退出前 run 仍在跑', beforeExit.state);
const runId = started2.runId;
note(typeof runId === 'string', 'A 启动 run 并拿到 runId', String(runId));
note(started2.workshop === workshopDir, '回执带正确 workshop 身份', String(started2.workshop));

// A 直接退出（模拟 Agent 关掉 MCP 子进程）
await a.stop();
report.push(`退出  MCP A 已退出（pid=${a.child.pid}）`);

// --- B：新开一个 MCP 进程，凭 runId 找回并等待
const b = startMcp(workshopDir);
await b.handshake('xproc-b');
await b.call('tools/list', {});
const inspected = await b.tool('inspect', { runId });
note(['running', 'succeeded'].includes(inspected.state), 'B 能凭 runId 查到 A 启动的 run', inspected.state);
const waited = await b.tool('wait', { runId, timeoutMs: 60_000 });
note(waited.summary?.status === 'succeeded', 'B 等到 run 正常结束', String(waited.summary?.status));
const onDisk = JSON.parse(await fs.readFile(path.join(workshopDir, '.agent-toolkit', 'runs', runId, 'logs', 'summary.json'), 'utf8'));
note(onDisk.status === 'succeeded', 'summary.json 由 worker 自己落盘');

// --- 取消链路：B 再起一条，C 取消
const c = startMcp(workshopDir);
await c.handshake('xproc-c');
const long = await b.tool('run_inline', {
  id: 'xproc-cancel',
  waitMs: 0,
  steps: [{ id: 'many', capability: 'split-lines', input: { text: '$item.text' }, map: { over: '$input.items' }, concurrency: 1 }],
  input: { items: bulk },
});
const cancelOut = await c.tool('cancel', { runId: long.runId });
note(cancelOut.cancelRequested === true || cancelOut.status === 'succeeded', 'C 能取消 B 启动的 run', JSON.stringify(cancelOut.status));
const finalInspect = await b.tool('inspect', { runId: long.runId });
note(['cancelled', 'succeeded'].includes(finalInspect.state), '取消后状态可诊断', finalInspect.state);
await b.stop();
await c.stop();

await fs.rm(workshopDir, { recursive: true, force: true });
console.log(report.join('\n'));
process.exit(report.some((line) => line.startsWith('失败')) ? 1 : 0);
