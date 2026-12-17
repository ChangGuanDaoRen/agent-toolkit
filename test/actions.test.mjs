// 第三档新增能力的测试：merge/slice/replace 文本动作、数值判、车间根、类型校验、步骤级 map。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as service from '../src/core/service.mjs';
import { run as mergeRun } from '../src/capabilities/merge-text.mjs';
import { run as sliceRun } from '../src/capabilities/slice-text.mjs';
import { run as replaceRun } from '../src/capabilities/replace-text.mjs';
import { run as verifyNumberRun } from '../src/capabilities/verify-number.mjs';
import { run as readFileRun } from '../src/capabilities/read-file.mjs';

test('merge-text：空串跳过、默认双换行', async () => {
  const out = await mergeRun({ parts: ['第一段', '', '第二段'] });
  assert.equal(out.parts, 2);
  assert.equal(out.text, `第一段\n\n第二段`);
  await assert.rejects(() => mergeRun({ parts: [] }), /MERGE_NO_PARTS|MERGE_EMPTY/);
});

test('slice-text：按标题切到下一个同级标题', async () => {
  const text = ['# 一', 'a', '## 甲', 'x', '## 乙', 'y'].join('\n');
  const out = await sliceRun({ text, heading: '甲' });
  assert.equal(out.text, ['## 甲', 'x'].join('\n'));
  assert.equal(out.fromLine, 3);
  await assert.rejects(() => sliceRun({ text, heading: '不存在' }), /SLICE_HEADING_NOT_FOUND/);
});

test('slice-text：按行号切', async () => {
  const out = await sliceRun({ text: '1\n2\n3\n4', startLine: 2, endLine: 3 });
  assert.equal(out.text, '2\n3');
  assert.equal(out.lines, 2);
});

test('replace-text：唯一、不唯一、全替换', async () => {
  // 返回里多带 matchNewlines / newlineStyle：调用方要能看出实际用了哪种换行匹配
  const plain = await replaceRun({ text: 'a-b', from: 'a', to: 'c' });
  assert.equal(plain.text, 'c-b');
  assert.equal(plain.count, 1);
  assert.equal(plain.changed, true);
  assert.equal(plain.matchNewlines, 'exact');
  await assert.rejects(() => replaceRun({ text: 'aa', from: 'a', to: 'b' }), /REPLACE_NOT_UNIQUE/);
  assert.equal((await replaceRun({ text: 'aa', from: 'a', to: 'b', all: true })).text, 'bb');
  assert.equal((await replaceRun({ text: 'x', from: 'z', to: 'y' })).changed, false);
});

test('verify-number：区间、误差、非数字', async () => {
  const ok = await verifyNumberRun({ values: [1, 2, 3], min: 0, max: 5 });
  assert.equal(ok.pass, true);
  assert.equal(ok.checked, 3);

  const bad = await verifyNumberRun({ values: [1, 9, 3], min: 0, max: 5, unit: 'μA' });
  assert.equal(bad.pass, false);
  assert.equal(bad.failures.length, 1);
  assert.match(bad.failures[0].reason, /大于最大值 5μA/);

  const off = await verifyNumberRun({ value: 10.4, expected: 10, tolerance: 0.3 });
  assert.equal(off.pass, false);

  const notNumber = await verifyNumberRun({ values: [1, 'x'] });
  assert.equal(notNumber.pass, false);
  assert.match(notNumber.failures[0].reason, /不是有限数字/);

  await assert.rejects(() => verifyNumberRun({ value: 1, expected: 2 }), /VERIFY_NUMBER_TOLERANCE/);
});

test('read-file：全盘可读（排除秘密目录），工作区内相对路径正常读取', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-read-'));
  const workshopDir = path.join(root, 'shop');
  const outsideDir = path.join(root, 'outside');
  await fs.mkdir(workshopDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(workshopDir, 'ok.txt'), '车间里的内容，够长就行', 'utf8');
  await fs.writeFile(path.join(outsideDir, 'no.txt'), '界外内容也可以读', 'utf8');
  const outside = await readFileRun({ path: path.join(outsideDir, 'no.txt') }, { workshopDir });
  assert.ok(outside.bytes > 10);
  const prev = process.env.AGENT_TOOLKIT_SECRET_DIRS;
  process.env.AGENT_TOOLKIT_SECRET_DIRS = outsideDir;
  try {
    await assert.rejects(() => readFileRun({ path: path.join(outsideDir, 'no.txt') }, { workshopDir }), /SECRET_PATH_DENIED/);
  } finally {
    if (prev === undefined) delete process.env.AGENT_TOOLKIT_SECRET_DIRS;
    else process.env.AGENT_TOOLKIT_SECRET_DIRS = prev;
  }
  const out = await readFileRun({ path: path.join(workshopDir, 'ok.txt') }, { workshopDir });
  assert.ok(out.bytes > 10);
});

test('类型校验：string 输出塞进 array 参数，提交时就拒', async () => {
  await assert.rejects(
    () => service.startRun({
      id: 'type-mismatch',
      steps: [
        { id: 'read', capability: 'read-file', input: { path: 'C:/agent/workspace/sample.txt' } },
        { id: 'dec', capability: 'decode-text', input: { base64: '$steps.read.output.base64' } },
        { id: 'merge', capability: 'merge-text', input: { parts: '$steps.dec.output.text' } },
      ],
    }, {}),
    /PROGRAM_TYPE_MISMATCH/,
  );
});

test('步骤级 map：对数组每个元素执行同一能力，输出收集成数组', async () => {
  const { done } = await service.startRun({
    id: 'map-test',
    steps: [
      { id: 'rep', capability: 'replace-text', map: '$input.items', input: { text: '$item', from: 'a', to: 'b', all: true } },
    ],
  }, { items: ['aa', 'ba'] });
  const summary = await done;
  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.steps[0].mapped, true);
  assert.equal(summary.steps[0].count, 2);
  const outputs = summary.steps[0].output;
  assert.equal(outputs[0].text, 'bb');
  assert.equal(outputs[1].text, 'bb');
});
