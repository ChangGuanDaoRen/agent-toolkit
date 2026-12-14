// 模型传递与角色：Agent 的模型 → Workshop env → 工序里的 role / 显式 model。
// 重点：不能静默换模型。跑完要能看到「实际用了哪个模型」，与配置默认值分开。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

let server;
let seen = [];

before(async () => {
  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seen.push({ model: body.model, thinking: body.thinking ?? null, effort: body.reasoning_effort ?? null });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: '好' } }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      model: body.model,
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('summary 记录「实际用了哪些模型」，默认模型与角色模型分开', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roles-run-'));
  process.env.MY_WORKSHOP_DATA_DIR = root;
  process.env.MY_WORKSHOP_LLM_URL = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  process.env.MY_WORKSHOP_LLM_KEY = 'test-only';
  process.env.MY_WORKSHOP_LLM_MODEL = 'default-model';
  const service = await import('../src/core/service.mjs');
  seen = [];
  try {
    const { done } = await service.startRun({
      id: 'roles-run',
      steps: [
        // 显式 model：请求里必须是它
        { id: 'a', capability: 'draft', input: { materials: '材料', model: 'explicit-model' } },
        // 不给 model：用配置默认
        { id: 'b', capability: 'draft', input: { materials: '材料' } },
      ],
    }, {});
    const summary = await done;
    assert.equal(summary.status, 'succeeded', JSON.stringify(summary.steps.map((step) => [step.id, step.status, step.error])));
    assert.deepEqual(seen.map((item) => item.model), ['explicit-model', 'default-model']);
    // 实际用到的模型要能列出来：默认模型不是唯一真相
    assert.deepEqual([...summary.models].sort(), ['default-model', 'explicit-model']);
    assert.equal(summary.model, 'default-model');
    // 默认模型确实被用过（b 步）：不该报「默认模型只是摆设」
    assert.equal(summary.modelIsDefaultOnly, undefined);
  } finally {
    delete process.env.MY_WORKSHOP_LLM_URL;
    delete process.env.MY_WORKSHOP_LLM_KEY;
    delete process.env.MY_WORKSHOP_LLM_MODEL;
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('只跑默认模型时不加 modelIsDefaultOnly（不制造假警告）', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roles-run2-'));
  process.env.MY_WORKSHOP_DATA_DIR = root;
  process.env.MY_WORKSHOP_LLM_URL = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  process.env.MY_WORKSHOP_LLM_KEY = 'test-only';
  process.env.MY_WORKSHOP_LLM_MODEL = 'default-model';
  const service = await import('../src/core/service.mjs');
  try {
    const { done } = await service.startRun({
      id: 'roles-run2',
      steps: [{ id: 'a', capability: 'draft', input: { materials: '材料' } }],
    }, {});
    const summary = await done;
    assert.deepEqual(summary.models, ['default-model']);
    assert.equal(summary.modelIsDefaultOnly, undefined);
  } finally {
    delete process.env.MY_WORKSHOP_LLM_URL;
    delete process.env.MY_WORKSHOP_LLM_KEY;
    delete process.env.MY_WORKSHOP_LLM_MODEL;
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('默认模型一次都没用上时必须标出来（否则就是静默换模型）', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roles-run3-'));
  process.env.MY_WORKSHOP_DATA_DIR = root;
  process.env.MY_WORKSHOP_LLM_URL = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  process.env.MY_WORKSHOP_LLM_KEY = 'test-only';
  process.env.MY_WORKSHOP_LLM_MODEL = 'default-model';
  const service = await import('../src/core/service.mjs');
  try {
    const { done } = await service.startRun({
      id: 'roles-run3',
      steps: [{ id: 'a', capability: 'draft', input: { materials: '材料', model: 'only-this-one' } }],
    }, {});
    const summary = await done;
    assert.deepEqual(summary.models, ['only-this-one']);
    assert.equal(summary.modelIsDefaultOnly, true, '默认模型没被用过，必须显式标出来');
  } finally {
    delete process.env.MY_WORKSHOP_LLM_URL;
    delete process.env.MY_WORKSHOP_LLM_KEY;
    delete process.env.MY_WORKSHOP_LLM_MODEL;
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});
