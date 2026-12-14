// 委员的思考档位经 env 传进工人：thinking 与 reasoning_effort 原样发给上游，不在这里重新猜厂商。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const bodies = [];
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: '好' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
after(() => new Promise((resolve) => server.close(resolve)));

const config = {
  llm: {
    url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
    key: 'test-only', model: 'm1',
    thinkingSpec: { level: 'high', thinking: { type: 'enabled' }, reasoning_effort: 'high' },
  },
};

test('thinkingSpec：thinking.type 与 reasoning_effort 都发出去', async () => {
  const { complete } = await import('../src/core/llm-client.mjs');
  await complete({ system: 's', user: 'u', config });
  const body = bodies.at(-1);
  assert.deepEqual(body.thinking, { type: 'enabled' });
  assert.equal(body.reasoning_effort, 'high');
});

test('thinkingSpec 里 thinking:false（本地 llama 关思考）发 chat_template_kwargs', async () => {
  const { complete } = await import('../src/core/llm-client.mjs');
  await complete({ system: 's', user: 'u', config: { llm: { ...config.llm, thinkingSpec: { level: 'off', thinking: false } } } });
  const body = bodies.at(-1);
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(body.thinking, undefined);
});
