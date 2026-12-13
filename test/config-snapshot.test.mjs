// 模型配置在起跑时定格：面板一个进程看多个车间，环境变量会被下一个请求改掉；
// 一次跑 5 分钟的工序不该中途换到别的车间的模型端点。这里盯住 llm-client 认不认传进来的快照。
import test from 'node:test';
import assert from 'node:assert/strict';
import { complete } from '../src/core/llm-client.mjs';

const realFetch = globalThis.fetch;

function stubFetch(calls) {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      choices: [{ message: { content: '好的' } }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      model: JSON.parse(init.body).model,
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

test('快照里的端点与模型优先于环境变量', async (t) => {
  const calls = [];
  stubFetch(calls);
  t.after(() => { globalThis.fetch = realFetch; });
  process.env.MY_WORKSHOP_LLM_URL = 'http://env-should-not-be-used/v1/chat/completions';
  process.env.MY_WORKSHOP_LLM_MODEL = 'env-model';
  t.after(() => { delete process.env.MY_WORKSHOP_LLM_URL; delete process.env.MY_WORKSHOP_LLM_MODEL; });

  const result = await complete({
    system: 's',
    user: 'u',
    config: { llm: { url: 'http://snapshot.example/v1/chat/completions', model: 'snap-model', key: 'k' }, sources: ['snap.json'] },
  });
  assert.equal(result.text, '好的');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://snapshot.example/v1/chat/completions');
  assert.equal(calls[0].body.model, 'snap-model');
});

test('快照缺配置时，报错里说的是快照读到的文件，不是此刻的环境变量', async () => {
  process.env.MY_WORKSHOP_CONFIG = 'C:/does/not/exist/should-not-leak.json';
  try {
    await assert.rejects(
      () => complete({ system: 's', user: 'u', config: { llm: {}, sources: ['C:/workshop/.my-workshop/config.json'] } }),
      (error) => {
        assert.match(error.message, /LLM_NOT_CONFIGURED/);
        assert.ok(error.message.includes('C:/workshop/.my-workshop/config.json'));
        assert.ok(!error.message.includes('should-not-leak'));
        return true;
      },
    );
  } finally {
    delete process.env.MY_WORKSHOP_CONFIG;
  }
});
