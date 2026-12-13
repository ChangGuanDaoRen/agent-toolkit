// 结构化抽取：verify-data 的 JSON 结构检查 + extract 的 schema 参数。
// 起因：从 installed.md 抽 27 条 Scoop 记录，extract 一次就产出了合法 JSON，
// 但当时的验收只写了「以 [ 开头、含 name/version/bucket」，漏项、错版本、多字段都看不出来。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { contract as verifyData } from '../src/capabilities/verify-data.mjs';
import { contract as extract } from '../src/capabilities/extract.mjs';

after(() => {
  delete process.env.MY_WORKSHOP_LLM_URL;
  delete process.env.MY_WORKSHOP_LLM_KEY;
  delete process.env.MY_WORKSHOP_LLM_MODEL;
});

const rows = Array.from({ length: 27 }, (_, index) => ({
  name: `pkg-${String(index).padStart(2, '0')}`,
  version: `1.0.${index}`,
  bucket: index === 26 ? 'versions' : 'main',
}));

test('verify-data：JSON 结构四件套（合法 / 条数 / 必填字段 / 唯一）', async () => {
  const text = JSON.stringify(rows, null, 2);
  const ok = await verifyData.run({
    text,
    expect: { json: true, jsonLength: 27, jsonRequired: ['name', 'version', 'bucket'], jsonUnique: 'name' },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.checks.map((check) => check.name), ['json', 'jsonLength', 'jsonRequired', 'jsonUnique']);

  // 漏一条 → 条数不过
  const missing = await verifyData
    .run({ text: JSON.stringify(rows.slice(0, 26)), expect: { jsonLength: 27 } })
    .catch((error) => error);
  assert.match(missing.message, /VERIFY_FAILED:jsonLength/);

  // 重复 name → 唯一性不过
  const dup = await verifyData
    .run({ text: JSON.stringify([...rows.slice(0, 26), rows[0]]), expect: { jsonUnique: 'name' } })
    .catch((error) => error);
  assert.match(dup.message, /VERIFY_FAILED:jsonUnique/);

  // 某项缺字段 → 必填不过，并指到具体位置
  const broken = [...rows.slice(0, 26), { name: 'x', version: '1' }];
  const bad = await verifyData
    .run({ text: JSON.stringify(broken), expect: { jsonRequired: ['name', 'version', 'bucket'] } })
    .catch((error) => error);
  assert.match(bad.message, /VERIFY_FAILED:jsonRequired/);
  assert.match(bad.details.checks.find((check) => check.name === 'jsonRequired').actual, /\[26\]\.bucket/);

  // 不是 JSON → json 检查失败
  const notJson = await verifyData.run({ text: '一行一条的要点', expect: { json: true } }).catch((error) => error);
  assert.match(notJson.message, /VERIFY_FAILED:json/);
});

async function mockServer(contents) {
  let calls = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      JSON.parse(body);
      const content = contents[Math.min(calls, contents.length - 1)];
      calls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'fake-model', choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port, calls: () => calls };
}

const SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    required: ['name', 'version', 'bucket'],
    additionalProperties: false,
    properties: { name: { type: 'string' }, version: { type: 'string' }, bucket: { type: 'string' } },
  },
};

test('extract + schema：模型输出带围栏的顶层数组也能解析成 data，text 是规范 JSON', async () => {
  const mocked = await mockServer(['```json\n[{"name":"7zip","version":"26.06","bucket":"main"}]\n```']);
  process.env.MY_WORKSHOP_LLM_URL = `http://127.0.0.1:${mocked.port}/v1/chat/completions`;
  process.env.MY_WORKSHOP_LLM_KEY = 'test-key';
  process.env.MY_WORKSHOP_LLM_MODEL = 'fake-model';

  try {
    const out = await extract.run({ material: '任意材料', focus: '抽记录', schema: SCHEMA });
    assert.deepEqual(out.data, [{ name: '7zip', version: '26.06', bucket: 'main' }]);
    assert.equal(out.text, JSON.stringify(out.data, null, 2));
  } finally {
    mocked.server.close();
  }
});

test('extract + schema：形状不对会修一次，两次都不对才失败', async () => {
  const mocked = await mockServer(['[{"name":"缺版本"}]', '[{"name":"还是缺"}]']);
  process.env.MY_WORKSHOP_LLM_URL = `http://127.0.0.1:${mocked.port}/v1/chat/completions`;
  process.env.MY_WORKSHOP_LLM_KEY = 'test-key';
  process.env.MY_WORKSHOP_LLM_MODEL = 'fake-model';

  try {
    await assert.rejects(extract.run({ material: '任意材料', schema: SCHEMA }), /LLM_OUTPUT_INVALID/);
    assert.equal(mocked.calls(), 2);
  } finally {
    mocked.server.close();
  }
});
