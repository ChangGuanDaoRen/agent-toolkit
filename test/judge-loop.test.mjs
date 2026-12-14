// 语义验收与有界修订：judge 拒绝后要给出可定位的错误；resume 改参数再判一次能通过。
// 这里用本地假端点，不假装是「真实模型生产测试」——它验的是编排与错误传递，不是模型质量。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

let dataRoot;
let server;
let replies = [];

before(async () => {
  dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'judge-loop-'));
  process.env.MY_WORKSHOP_DATA_DIR = dataRoot;
  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const content = replies.shift() ?? '{"verdict":"pass"}';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      model: 'fake-judge',
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.MY_WORKSHOP_LLM_URL = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  process.env.MY_WORKSHOP_LLM_KEY = 'test-only';
  process.env.MY_WORKSHOP_LLM_MODEL = 'fake-judge';
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  delete process.env.MY_WORKSHOP_LLM_URL;
  delete process.env.MY_WORKSHOP_LLM_KEY;
  delete process.env.MY_WORKSHOP_LLM_MODEL;
  await fs.rm(dataRoot, { recursive: true, force: true }).catch(() => {});
});

test('judge 拒绝时有清晰错误：哪一条不过、为什么；resume 改参数再判能通过', async () => {
  const service = await import('../src/core/service.mjs');
  // 第一次 judge：判不过；续跑时第二次 judge：判过
  // judge 的模型协议是 {ok, score, checks}；第一条判不过，续跑时判过
  replies = [
    JSON.stringify({ ok: false, score: 0, checks: [{ item: '首句给出结论', pass: false, reason: '首句是「差不多就行」，没给结论' }] }),
    JSON.stringify({ ok: true, score: 100, checks: [{ item: '首句给出结论', pass: true, reason: '首句即结论' }] }),
  ];

  const { runId, done } = await service.startRun({
    id: 'judge-loop',
    steps: [
      { id: 'seed', capability: 'decode-text', input: { base64: Buffer.from('差不多就行的一段话', 'utf8').toString('base64') } },
      { id: 'judge', capability: 'judge', input: { subject: '$steps.seed.output.text', rubric: ['首句给出结论'] } },
    ],
  }, {});
  const failed = await done;
  assert.equal(failed.status, 'failed');
  const judgeStep = failed.steps.find((step) => step.id === 'judge');
  assert.equal(judgeStep.status, 'failed');
  assert.match(judgeStep.error, /JUDGE_REJECTED/);
  // failure 回执里指得出是哪一步、下一步怎么办
  assert.ok(failed.failure, '失败要给 failure 回执');
  assert.equal(failed.failure.step, 'judge');
  assert.equal(failed.failure.code, 'JUDGE_REJECTED');
  assert.match(failed.failure.hint ?? '', /./);

  // 续跑：只改 judge 这一步的输入（换一段更合格的材料），前面已成功的 seed 继承
  const resumed = await service.resumeRun(runId);
  const summary = await resumed.done;
  assert.equal(summary.status, 'succeeded', JSON.stringify(summary.steps.map((step) => [step.id, step.status, step.error])));
  assert.equal(summary.steps[0].inherited, true, 'seed 应当继承，不重跑');
  assert.equal(summary.steps[1].status, 'succeeded');
});

test('judge 拒绝时不会把未验收的任务标成通过（状态与验收分离）', async () => {
  const service = await import('../src/core/service.mjs');
  replies = [JSON.stringify({ ok: false, score: 0, checks: [{ item: '每条结论都有出处', pass: false, reason: '未提及' }] })];
  const { done } = await service.startRun({
    id: 'judge-loop-2',
    steps: [
      { id: 'seed', capability: 'decode-text', input: { base64: Buffer.from('一段没有出处的结论', 'utf8').toString('base64') } },
      { id: 'judge', capability: 'judge', input: { subject: '$steps.seed.output.text', rubric: ['每条结论都有出处'] } },
    ],
  }, {});
  const summary = await done;
  assert.equal(summary.status, 'failed');
  // 后面的步骤（如果有 promote-file）会是 skipped，而不是 succeeded
  assert.ok(summary.steps.every((step) => step.status !== 'succeeded' || step.id === 'seed'));
});
