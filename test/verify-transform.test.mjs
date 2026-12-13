// 本轮由「长文摘要」测试暴露的两个契约问题：
// 1) verify-data 只给 base64 时不能验关键词，逼工序多接一个 decode-text 步；
// 2) fill-template 把数组按 JSON 展开，切好的条目拼回模板时带引号和逗号。
import test from 'node:test';
import assert from 'node:assert/strict';

import { contract as verifyData } from '../src/capabilities/verify-data.mjs';
import { contract as fillTemplate } from '../src/capabilities/fill-template.mjs';

test('verify-data：只给 base64（合法 UTF-8）也能验大小和关键词', async () => {
  const text = '结论：dsh 装配从空列表起手，按 profile → 补丁 → 用户 → 插件 四层叠加。loader 负责装配。';
  const base64 = Buffer.from(text, 'utf8').toString('base64');

  const result = await verifyData.run({
    base64,
    expect: { minBytes: 40, maxBytes: 500, contains: 'loader' },
  });
  assert.equal(result.ok, true);
  assert.equal(result.checks.length, 3);
  assert.equal(result.checks.every((check) => check.ok), true);
});

test('verify-data：base64 是二进制 → 关键词检查报 VERIFY_NEEDS_TEXT，大小仍能验', async () => {
  const base64 = Buffer.from([0xff, 0xfe, 0x00, 0x80]).toString('base64');

  await assert.rejects(
    verifyData.run({ base64, expect: { contains: 'x' } }),
    /VERIFY_NEEDS_TEXT/,
  );

  const sizeOnly = await verifyData.run({ base64, expect: { minBytes: 1, maxBytes: 10 } });
  assert.equal(sizeOnly.ok, true);
});

test('fill-template：数组按行拼接，不再 JSON 展开；对象仍按 JSON', async () => {
  const lines = ['第一条要点', '第二条要点', '第三条要点'];
  const out = await fillTemplate.run({
    template: '要点如下：\n{{points}}\n\n统计：{{meta}}',
    vars: { points: lines, meta: { count: 3 } },
  });

  assert.equal(out.text, `要点如下：\n第一条要点\n第二条要点\n第三条要点\n\n统计：${JSON.stringify({ count: 3 }, null, 2)}`);
  assert.deepEqual(out.used, ['points', 'meta']);
});

test('verify-data：中文字数用字符数判，不被字节数误导', async () => {
  const text = '结论先行，术语要解释。';  // 11 个字符，但 33 字节（UTF-8 中文 3 字节）
  const base64 = Buffer.from(text, 'utf8').toString('base64');

  const ok = await verifyData.run({ base64, expect: { minChars: 10, maxChars: 12 } });
  assert.equal(ok.ok, true);
  assert.equal(ok.checks.find((check) => check.name === 'minChars').actual, 11);

  await assert.rejects(
    verifyData.run({ base64, expect: { maxChars: 10 } }),
    /VERIFY_FAILED:maxChars/,
  );
  // 二进制不能算字数
  await assert.rejects(
    verifyData.run({ base64: Buffer.from([0xff, 0xfe]).toString('base64'), expect: { minChars: 1 } }),
    /VERIFY_NEEDS_TEXT/,
  );
});

test('verify-data：containsAll 全命中才算过，notContainsAny 一个都不许出现', async () => {
  const text = '结论：四层叠加。依据：profile 与补丁。边界：不换契约。';
  const base64 = Buffer.from(text, 'utf8').toString('base64');

  const ok = await verifyData.run({
    base64,
    expect: {
      containsAll: ['结论', '四层', '契约'],
      notContainsAny: ['docs/architecture', '--dump-config', '行号'],
    },
  });
  assert.equal(ok.ok, true);

  const bad = await verifyData.run({
    base64,
    expect: { containsAll: ['结论', '没有的词'], notContainsAny: ['补丁'] },
  }).catch((error) => error);
  assert.match(bad.message, /VERIFY_FAILED/);
  // 失败时要能看出缺了哪个、命中了哪个
  const checks = bad.details.checks;
  assert.match(checks.find((check) => check.name === 'containsAll').actual, /没有的词/);
  assert.match(checks.find((check) => check.name === 'notContainsAny').actual, /补丁/);
});

test('promote-file：to 给成目录时明确报 PROMOTE_TO_IS_DIR，不是裸 EISDIR', async () => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { contract: promote } = await import('../src/capabilities/promote-file.mjs');

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'promote-dir-'));
  const staging = path.join(root, 'staging');
  const output = path.join(root, 'output');
  const workshop = path.join(root, 'workshop');
  await fs.mkdir(staging, { recursive: true });
  await fs.mkdir(output, { recursive: true });
  await fs.mkdir(workshop, { recursive: true });
  await fs.writeFile(path.join(staging, 'a.txt'), 'hi');

  await assert.rejects(
    promote.run({ path: 'a.txt', to: workshop }, { stagingDir: staging, outputDir: output, workshopDir: workshop }),
    /PROMOTE_TO_IS_DIR/,
  );
  await fs.rm(root, { recursive: true, force: true });
});
