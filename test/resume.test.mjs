// 续跑（resume）的测试：失败的工序能继承已成功的步骤，从断点接着跑。
// 重点验三件事：继承的步骤不重跑、patch 能改失败步的输入、旧 run 不被改动。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import * as service from '../src/core/service.mjs';

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-resume-'));
process.env.MY_WORKSHOP_DATA_DIR = tmpRoot;

after(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

const PROGRAM = {
  id: 'test-resume',
  steps: [
    { id: 'read', capability: 'read-file', input: { path: 'package.json' } },
    { id: 'check', capability: 'verify-data', input: { base64: '$steps.read.output.base64', expect: { minChars: 999999 } } },
  ],
};

test('续跑：继承已成功的步骤，patch 改掉失败步的输入后成功', async () => {
  const first = await service.startRun(PROGRAM, {});
  const failed = await first.done;
  assert.equal(failed.status, 'failed', '第一次应当失败在 check');

  const { runId: nextId, done } = await service.resumeRun(failed.runId, {
    patch: { check: { expect: { minChars: 10 } } },
  });
  const resumed = await done;

  assert.equal(resumed.status, 'succeeded');
  assert.equal(resumed.resumedFrom, failed.runId);
  assert.equal(resumed.steps[0].inherited, true, 'read 应当标记为继承');
  assert.equal(resumed.steps[0].attempts, undefined, '继承的步骤不重新执行，不该有 attempts');
  assert.equal(resumed.steps[1].status, 'succeeded');
  assert.notEqual(resumed.runId, failed.runId, '续跑用新的 runId');
});

test('续跑：不改参数时仍然在同一步失败，且继承依旧生效', async () => {
  const first = await service.startRun(PROGRAM, {});
  const failed = await first.done;

  const { done } = await service.resumeRun(failed.runId);
  const again = await done;

  assert.equal(again.status, 'failed');
  assert.equal(again.steps[0].inherited, true);
  assert.match(again.steps[1].error ?? '', /VERIFY_FAILED/);
});

test('续跑：每一步都成功时拒绝续跑', async () => {
  const okProgram = {
    id: 'test-resume-ok',
    steps: [{ id: 'read', capability: 'read-file', input: { path: 'package.json' } }],
  };
  const { runId, done } = await service.startRun(okProgram, {});
  const summary = await done;
  assert.equal(summary.status, 'succeeded');

  await assert.rejects(() => service.resumeRun(runId), /RUN_ALREADY_SUCCEEDED|NOTHING_TO_RESUME/);
});

test('续跑：旧 run 的摘要保持原样，不被续跑改动', async () => {
  const first = await service.startRun(PROGRAM, {});
  const failed = await first.done;

  await (await service.resumeRun(failed.runId, { patch: { check: { expect: { minChars: 1 } } } })).done;

  const reloaded = await service.inspectRun(failed.runId);
  assert.equal(reloaded.summary.status, 'failed', '旧 run 仍应是 failed');
  assert.equal(reloaded.summary.steps[1].status, 'failed');
});
