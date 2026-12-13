// 模型结果审计：哈希按「真正交出去的东西」算、修正调用用量不丢、judge 的 ok/score 由程序重算。
// 用本地假端点，不打真实 API。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

const hash = (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');

async function mockChat(script) {
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const reply = script[Math.min(index, script.length - 1)];
    index += 1;
    if (reply.stream === false || reply.json) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.json));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const piece of reply.text ?? []) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  return {
    config: { llm: { url, model: 'mock-model', key: 'test-only' } },
    calls: () => index,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const jsonReply = (value, usage, model = 'mock-model') => ({
  json: { choices: [{ message: { content: typeof value === 'string' ? value : JSON.stringify(value) } }], usage, model },
});

test('draft：重写一次后，hash/模型/用量都按最终那一稿', async () => {
  const mock = await mockChat([
    jsonReply('第一稿写得很长很长很长很长很长很长很长很长很长很长很长', { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 }, 'first-model'),
    jsonReply('短稿。', { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }, 'second-model'),
  ]);
  try {
    const { run } = await import('../src/capabilities/draft.mjs');
    const out = await run({ materials: '材料', maxChars: 10 }, { config: mock.config });
    assert.equal(out.text, '短稿。');
    assert.equal(out.model, 'second-model', '模型要记第二稿的');
    assert.equal(out.outputSha256, hash('短稿。'), '哈希按最终交付文本算');
    assert.equal(out.usage.total_tokens, 37, '两稿用量要相加');
    assert.equal(mock.calls(), 2);
  } finally {
    await mock.close();
  }
});

test('extract：给了 schema 时哈希按规范化后的 JSON 算；没给 schema 时按截断后的文本算', async () => {
  const mock = await mockChat([
    jsonReply([{ b: 2, a: 1 }], { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 }),
  ]);
  try {
    const { run } = await import('../src/capabilities/extract.mjs');
    const schema = { type: 'array', items: { type: 'object' } };
    const out = await run({ material: '材料', schema }, { config: mock.config });
    assert.equal(out.text, JSON.stringify(out.data, null, 2));
    assert.equal(out.outputSha256, hash(out.text), '不能拿模型原始返回的哈希');
  } finally {
    await mock.close();
  }

  const mock2 = await mockChat([
    jsonReply('一\n二\n三', { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }),
  ]);
  try {
    const { run } = await import('../src/capabilities/extract.mjs');
    const out = await run({ material: '材料', maxPoints: 2 }, { config: mock2.config });
    assert.equal(out.text, '一\n二');
    assert.equal(out.outputSha256, hash('一\n二'));
  } finally {
    await mock2.close();
  }
});

test('结构化修正：第一次 JSON 不合法，第二次通过；两次用量都算', async () => {
  const mock = await mockChat([
    jsonReply('这不是 JSON', { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }),
    jsonReply({ a: 1 }, { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 }),
  ]);
  try {
    const { complete } = await import('../src/core/llm-client.mjs');
    const out = await complete({ system: 's', user: 'u', schema: { type: 'object', required: ['a'], properties: { a: { type: 'number' } } }, config: mock.config });
    assert.deepEqual(out.json, { a: 1 });
    assert.equal(out.attempts, 2);
    assert.equal(out.usage.total_tokens, 15, '修正那次也要计入');
    assert.equal(out.usage.prompt_tokens, 10);
  } finally {
    await mock.close();
  }
});

test('judge：ok 与 score 由程序按逐条结果重算，不吃模型自报的分数', async () => {
  const rubric = ['首句给结论', '数据带单位'];
  const mock = await mockChat([
    jsonReply({
      ok: true,
      score: 100,
      checks: [
        { item: '首句给结论', pass: true, reason: '第一句是结论' },
        { item: '数据带单位', pass: false, reason: '写的是 5 没有单位' },
      ],
    }, { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 }),
  ]);
  try {
    const { run } = await import('../src/capabilities/judge.mjs');
    await assert.rejects(
      () => run({ subject: '结论。5', rubric }, { config: mock.config }),
      (error) => {
        assert.match(error.message, /JUDGE_REJECTED/);
        assert.equal(error.details.ok, false);
        assert.equal(error.details.score, 50, '1/2 通过就是 50，模型说 100 不算');
        assert.equal(error.details.passed, 1);
        return true;
      },
    );
  } finally {
    await mock.close();
  }
});

test('judge：checks 的顺序/内容与清单不一致时报 JUDGE_SHAPE，不让「第 3 条」错位', async () => {
  const rubric = ['甲', '乙'];
  const mock = await mockChat([
    jsonReply({
      ok: true,
      score: 100,
      checks: [
        { item: '乙', pass: true, reason: '' },
        { item: '甲', pass: true, reason: '' },
      ],
    }, { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }),
  ]);
  try {
    const { run } = await import('../src/capabilities/judge.mjs');
    await assert.rejects(() => run({ subject: 'x', rubric }, { config: mock.config }), /JUDGE_SHAPE:第 1 条与验收清单不一致/);
  } finally {
    await mock.close();
  }
});
