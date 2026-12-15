// 并行调度验收（不进 npm test，手工跑）：用真实 MCP 工具调用证明 Agent 侧「先启动、再并行等」。
//
// 测的是行为，不是提示词：
//   1. 三条互不依赖的工作流都用 waitMs=0 启动，各自拿到 runId，总启动耗时远小于跑完的耗时；
//   2. 三条并行 wait 的总耗时接近「最慢那一条」，而不是三条之和；
//   3. 三条 runId 互不相同、各自属于同一个工作区且状态可独立观察。
//
// 用法：node scripts/parallel-check.mjs
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, textOf } from '../../my-agent/kernel/mcp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MCP = path.join(ROOT, 'src', 'mcp.mjs');

const report = [];
const note = (ok, label, extra = '') => {
  report.push(`${ok ? '通过' : '失败'}  ${label}${extra ? `：${extra}` : ''}`);
  return ok;
};

const workshopDir = await fs.mkdtemp(path.join(os.tmpdir(), 'par-ws-'));
const client = connect({
  serverName: 'my-workshop-parallel',
  command: process.execPath,
  args: [MCP, '--workshop', workshopDir],
});
await client.start();

const call = async (name, args) => {
  const result = await client.call(name, args);
  if (result?.isError) throw new Error(`工具错误 ${name}：${String(result.content?.[0]?.text ?? '').slice(0, 300)}`);
  const text = await textOf(result);
  try { return JSON.parse(text); } catch { return text; }
};

// 一条「要跑一两秒」的标准工作流：map 摊开足够多元素
const text = Array.from({ length: 4000 }, (_, i) => `row-${i}`).join('\n');
const makeProgram = (id, elements) => ({
  id,
  waitMs: 0,
  steps: [{
    id: 'work',
    capability: 'split-lines',
    input: { text: '$item.text' },
    map: { over: '$input.items' },
    concurrency: 1,
  }],
  input: { items: Array.from({ length: elements }, (_, i) => ({ text: `${i}|${text}` })) },
});

// 1) 快速启动三条
const startMs = Date.now();
const started = [];
for (const [id, elements] of [['par-a', 700], ['par-b', 700], ['par-c', 700]]) {
  started.push(await call('run_inline', makeProgram(id, elements)));
}
const startCost = Date.now() - startMs;
note(started.every((item) => typeof item.runId === 'string'), '三条工作流都用 waitMs=0 启动并各自拿到 runId', `${startCost}ms`);
note(new Set(started.map((item) => item.runId)).size === 3, '三条 runId 互不相同', started.map((item) => item.runId).join('、'));
note(startCost < 4000, '启动本身不阻塞（没有被第一条跑完拖住）', `${startCost}ms`);

// 2) 并行等
const waitMs = Date.now();
const waited = await Promise.all(started.map((item) => call('wait', { runId: item.runId, timeoutMs: 60000 })));
const parallelCost = Date.now() - waitMs;
note(waited.every((item) => item.summary?.status === 'succeeded'), '三条都跑完了', waited.map((item) => item.summary?.status).join('/'));
const durations = waited.map((item) => item.summary.endedAt && item.summary.startedAt
  ? new Date(item.summary.endedAt) - new Date(item.summary.startedAt)
  : null).filter((value) => Number.isFinite(value));
const sumDurations = durations.reduce((total, value) => total + value, 0);
const slowest = Math.max(...durations);
// 并行判定：总耗时明显小于「串行之和」。留余量，避免机器抖动导致误判。
note(
  parallelCost < sumDurations * 0.8,
  '并行等待的总耗时明显小于三条之和（真的并行，不是排队）',
  `并行 ${parallelCost}ms < 串行之和 ${sumDurations}ms（最慢一条 ${slowest}ms）`,
);

// 3) 每一条都能独立再查
for (const item of started) {
  const inspected = await call('inspect', { runId: item.runId });
  note(inspected.summary?.status === 'succeeded' && inspected.summary?.workshop === workshopDir, `单条可独立观察（${item.runId}）`, inspected.summary?.status);
}

await client.close();
await fs.rm(workshopDir, { recursive: true, force: true }).catch(() => {});
console.log(report.join('\n'));
process.exit(report.some((line) => line.startsWith('失败')) ? 1 : 0);
