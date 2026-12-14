// 思考把预算吃光、正文为空时：同一模型关掉思考再试一次，不换模型。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const bodies = [];
const replies = [
  { content: '', usage: { completion_tokens: 3400, total_tokens: 3500 } },
  { content: '终于有正文了', usage: { completion_tokens: 20, total_tokens: 120 } },
];
let index = 0;
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  const reply = replies[Math.min(index, replies.length - 1)];
  index += 1;
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: reply.content } }], usage: reply.usage, model: 'hy4flash-free' }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
after(() => new Promise((resolve) => server.close(resolve)));

const config = {
  llm: {
    url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
    key: 'test-only', model: 'hy4flash-free', maxTokens: 3400,
    thinkingSpec: { level: 'high', thinking: { type: 'enabled' }, reasoning_effort: 'high' },
  },
};

test('空正文 + 思考开：第二次请求关掉思考，模型不变', async () => {
  index = 0; bodies.length = 0;
  const { complete } = await import('../src/core/llm-client.mjs');
  const out = await complete({ system: 's', user: 'u', config });
  assert.equal(out.text, '终于有正文了');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].model, 'hy4flash-free');
  assert.deepEqual(bodies[1].thinking, { type: 'disabled' });
  assert.equal(bodies[1].reasoning_effort, undefined);
  assert.equal(out.usage.total_tokens, 3620, '两次用量都算');
});
