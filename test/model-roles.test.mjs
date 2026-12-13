// 任务级模型角色：按 config 的 llm.roles 选模型；显式 model 优先；没配角色就明说。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const models = [];
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  models.push(body.model);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: '好' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, model: body.model }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
after(() => new Promise((resolve) => server.close(resolve)));

const config = {
  llm: {
    url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
    key: 'test-only',
    model: 'default-m',
    roles: { extraction: 'extract-m', judge: { model: 'judge-m' } },
  },
};

test('role 选模型：字符串与对象两种写法都认；显式 model 覆盖 role', async () => {
  const { complete } = await import('../src/core/llm-client.mjs');
  await complete({ system: 's', user: 'u', role: 'extraction', config });
  assert.equal(models.at(-1), 'extract-m');
  await complete({ system: 's', user: 'u', role: 'judge', config });
  assert.equal(models.at(-1), 'judge-m');
  await complete({ system: 's', user: 'u', role: 'judge', model: 'override-m', config });
  assert.equal(models.at(-1), 'override-m', '显式 model 优先于角色');
});

test('没配角色：报 MODEL_ROLE_UNSET 并列出可用角色；角色名写错报 MODEL_ROLE_UNKNOWN', async () => {
  const { complete } = await import('../src/core/llm-client.mjs');
  await assert.rejects(() => complete({ system: 's', user: 'u', role: 'coding', config }), /MODEL_ROLE_UNSET:coding/);
  await assert.rejects(() => complete({ system: 's', user: 'u', role: 'cncoding', config }), /MODEL_ROLE_UNKNOWN:cncoding/);
});

test('工人能用角色：judge 带 role 时请求的是角色配的模型', async () => {
  const { run } = await import('../src/capabilities/judge.mjs');
  const rubric = ['首句给结论'];
  models.length = 0;
  // 假端点回的不是合法 JSON，judge 会报 LLM_OUTPUT_INVALID；这里只看请求用了哪个模型
  await run({ subject: '结论。', rubric, role: 'judge' }, { config }).catch(() => {});
  assert.equal(models[0], 'judge-m');
});
