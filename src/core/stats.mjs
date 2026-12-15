// 工作区表现统计：从运行摘要里聚合能力、模型与按天的成功率、耗时、重试、token。
// 纯函数（不读盘），service 负责把最近的 run 摘要喂进来，方便测试。
export function collectRunStats({ runs = [], sinceMs = 0 } = {}) {
  const byCapability = new Map();
  const byModel = new Map();
  const byDay = new Map();
  const errors = new Map();
  let totalRuns = 0;
  let failedRuns = 0;

  for (const run of runs) {
    const startedMs = Date.parse(run.startedAt ?? '');
    if (!Number.isFinite(startedMs) || startedMs < sinceMs) continue;
    totalRuns += 1;
    if (run.status === 'failed') failedRuns += 1;
    const day = new Date(startedMs).toISOString().slice(0, 10);
    const dayBucket = byDay.get(day) ?? { day, runs: 0, failed: 0, tokens: 0 };
    dayBucket.runs += 1;
    if (run.status === 'failed') dayBucket.failed += 1;
    const runTokens = Number(run.usage?.total_tokens ?? 0) || 0;
    dayBucket.tokens += runTokens;
    byDay.set(day, dayBucket);

    for (const step of run.steps ?? []) {
      const bucket = byCapability.get(step.capability) ?? {
        capability: step.capability, steps: 0, succeeded: 0, failed: 0, cancelled: 0,
        attempts: 0, durationMs: 0, timed: 0, tokens: 0,
      };
      bucket.steps += 1;
      if (step.status === 'succeeded') bucket.succeeded += 1;
      else if (step.status === 'failed') bucket.failed += 1;
      else if (step.status === 'cancelled') bucket.cancelled += 1;
      if (Number.isFinite(step.attempts)) bucket.attempts += step.attempts;
      if (Number.isFinite(step.durationMs)) { bucket.durationMs += step.durationMs; bucket.timed += 1; }
      if (Number.isFinite(step.usage?.total_tokens)) bucket.tokens += step.usage.total_tokens;
      byCapability.set(step.capability, bucket);
      if (step.error) {
        const code = String(step.error).split(':')[0].slice(0, 60) || 'UNKNOWN';
        errors.set(code, (errors.get(code) ?? 0) + 1);
      }

      const model = typeof step.output?.model === 'string' && step.output.model !== '' ? step.output.model : '';
      if (model !== '') {
        const modelBucket = byModel.get(model) ?? { model, steps: 0, tokens: 0, durationMs: 0, timed: 0, failed: 0 };
        modelBucket.steps += 1;
        if (step.status === 'failed') modelBucket.failed += 1;
        if (Number.isFinite(step.usage?.total_tokens)) modelBucket.tokens += step.usage.total_tokens;
        if (Number.isFinite(step.durationMs)) { modelBucket.durationMs += step.durationMs; modelBucket.timed += 1; }
        byModel.set(model, modelBucket);
      }
    }
  }

  const round = (value) => Math.round(value * 10) / 10;
  return {
    totals: {
      runs: totalRuns,
      failed: failedRuns,
      successRate: totalRuns ? round((totalRuns - failedRuns) / totalRuns) : null,
      tokens: [...byDay.values()].reduce((sum, item) => sum + item.tokens, 0),
    },
    byCapability: [...byCapability.values()].map((item) => ({
      ...item,
      failureRate: item.steps ? round(item.failed / item.steps) : 0,
      avgDurationMs: item.timed ? round(item.durationMs / item.timed) : null,
      avgAttempts: item.steps ? round(item.attempts / item.steps) : null,
    })).sort((a, b) => b.steps - a.steps),
    byModel: [...byModel.values()].map((item) => ({
      ...item,
      avgDurationMs: item.timed ? round(item.durationMs / item.timed) : null,
    })).sort((a, b) => b.steps - a.steps),
    byDay: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
    errorsByCode: [...errors.entries()].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count),
  };
}
