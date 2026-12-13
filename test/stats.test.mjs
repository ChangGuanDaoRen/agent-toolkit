// 车间统计：从运行摘要聚合能力与模型表现；窗口过滤；失败率与重试次数按步算。
import test from 'node:test';
import assert from 'node:assert/strict';
import { collectRunStats } from '../src/core/stats.mjs';

const now = Date.parse('2026-12-13T12:00:00Z');
const day = (iso) => new Date(iso).toISOString();
const runs = [
  {
    runId: 'run-1', status: 'succeeded', startedAt: day('2026-12-13T10:00:00Z'),
    usage: { total_tokens: 300 },
    steps: [
      { id: 'd', capability: 'draft', status: 'succeeded', durationMs: 2000, attempts: 1, output: { model: 'draft-m' }, usage: { total_tokens: 200 } },
      { id: 'j', capability: 'judge', status: 'succeeded', durationMs: 1000, attempts: 2, output: { model: 'judge-m' }, usage: { total_tokens: 100 } },
    ],
  },
  {
    runId: 'run-2', status: 'failed', startedAt: day('2026-12-12T10:00:00Z'),
    steps: [
      { id: 'd', capability: 'draft', status: 'failed', durationMs: 500, attempts: 3, error: 'LLM_HTTP_500:上游挂了' },
      { id: 'j', capability: 'judge', status: 'cancelled', durationMs: 0, attempts: 1 },
    ],
  },
  {
    runId: 'run-old', status: 'succeeded', startedAt: day('2026-11-01T10:00:00Z'),
    steps: [{ id: 'd', capability: 'draft', status: 'succeeded', durationMs: 9999, attempts: 1 }],
  },
];

test('按能力：步数、失败、取消、平均耗时与重试；窗口外的运行不算', () => {
  const stats = collectRunStats({ runs, sinceMs: now - 7 * 24 * 60 * 60 * 1000 });
  assert.equal(stats.totals.runs, 2);
  assert.equal(stats.totals.failed, 1);
  assert.equal(stats.totals.successRate, 0.5);
  const draft = stats.byCapability.find((item) => item.capability === 'draft');
  assert.equal(draft.steps, 2);
  assert.equal(draft.succeeded, 1);
  assert.equal(draft.failed, 1);
  assert.equal(draft.avgDurationMs, 1250);
  assert.equal(draft.avgAttempts, 2, '(1+3)/2');
  const judge = stats.byCapability.find((item) => item.capability === 'judge');
  assert.equal(judge.cancelled, 1);
});

test('按模型：只统计输出里带 model 的步；token 与耗时跟着走', () => {
  const stats = collectRunStats({ runs, sinceMs: now - 7 * 24 * 60 * 60 * 1000 });
  const draft = stats.byModel.find((item) => item.model === 'draft-m');
  assert.equal(draft.steps, 1);
  assert.equal(draft.tokens, 200);
  assert.equal(draft.avgDurationMs, 2000);
  const judge = stats.byModel.find((item) => item.model === 'judge-m');
  assert.equal(judge.steps, 1);
  assert.equal(judge.failed, 0);
});

test('错误码与按天：失败步的错误码保留前缀，按天统计运行数', () => {
  const stats = collectRunStats({ runs, sinceMs: now - 7 * 24 * 60 * 60 * 1000 });
  assert.deepEqual(stats.errorsByCode, [{ code: 'LLM_HTTP_500', count: 1 }]);
  assert.deepEqual(stats.byDay.map((item) => item.day), ['2026-12-12', '2026-12-13']);
  assert.equal(stats.byDay.at(-1).tokens, 300);
});
