// 失败回执（summary.failure）的测试：出错时回执要能直接决定下一步。
// 验四件事：指出哪一步、留下可疑输入（长文本只报字数）、给一句能动手的 hint、给出可粘的续跑命令。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import * as service from '../src/core/service.mjs';

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-diagnosis-'));
process.env.MY_WORKSHOP_DATA_DIR = tmpRoot;

after(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('校验失败：回执指出步骤、留输入摘要、给 hint 与续跑命令', async () => {
  const longText = '甲'.repeat(500);
  const program = {
    id: 'test-diagnosis',
    steps: [
      { id: 'merge', capability: 'merge-text', input: { parts: [longText, '乙'] } },
      { id: 'check', capability: 'verify-data', input: { text: '$steps.merge.output.text', expect: { minChars: 999999 } } },
    ],
  };
  const { runId, done } = await service.startRun(program, {});
  const result = await done;

  assert.equal(result.status, 'failed');
  assert.ok(result.failure, '失败时必须带 failure 回执');
  assert.equal(result.failure.step, 'check');
  assert.equal(result.failure.capability, 'verify-data');
  assert.equal(result.failure.status, 'failed');
  assert.match(result.failure.code, /VERIFY_FAILED|SCHEMA_INVALID/);
  assert.match(result.failure.message, /VERIFY_FAILED/);
  assert.ok(result.failure.hint.length > 0, '应当给一句能动手的 hint');
  assert.match(result.failure.resume, new RegExp(`resume ${runId} --patch`));
  // 错误步的输入摘要：过长字符串只报字数，不把正文塞回执
  const patch = JSON.parse(result.failure.resume.slice(result.failure.resume.indexOf('--patch ') + 8).replace(/^'|'$/g, ''));
  assert.equal(patch.check.expect.minChars, 999999);
  assert.equal(typeof result.failure.input.expect.minChars, 'number');
});

test('引用写错：静态校验当场拒；嵌套写错则运行时回执 REF_UNRESOLVED + hint', async () => {
  // 引用运行元数据：提交时就拒，不分配 runId、不跑任何一步
  await assert.rejects(
    () => service.startRun({
      id: 'test-ref-static',
      steps: [
        { id: 'merge', capability: 'merge-text', input: { parts: ['甲'] } },
        { id: 'check', capability: 'verify-data', input: { text: '$steps.merge.status' } },
      ],
    }, {}),
    /PROGRAM_REF_UNRESOLVED/,
  );

  // 嵌套路径静态查不出，跑到那一步由 REF_UNRESOLVED 兜住，回执里带 hint
  const { done } = await service.startRun({
    id: 'test-ref-nested',
    steps: [
      { id: 'merge', capability: 'merge-text', input: { parts: ['甲'] } },
      { id: 'check', capability: 'verify-data', input: { text: '$steps.merge.output.text.nope' } },
    ],
  }, {});
  const result = await done;
  assert.equal(result.status, 'failed');
  assert.equal(result.failure.code, 'REF_UNRESOLVED');
  assert.match(result.failure.hint, /引用/);
});

test('步骤级 map 失败也走同一段回执', async () => {
  // map.over 只接受引用；元素用 $item、下标用 $index
  const program = {
    id: 'test-map-failure',
    steps: [
      {
        id: 'each',
        capability: 'read-file',
        map: { over: '$input.list' },
        input: { path: '$item' },
      },
    ],
  };
  const { done } = await service.startRun(program, { list: ['C:/no-such-file-a.txt', 'C:/no-such-file-b.txt'] });
  const result = await done;
  assert.equal(result.status, 'failed');
  assert.equal(result.failure.step, 'each');
  assert.match(result.failure.code, /MAP_FAILED|READ_FAILED/);
});
