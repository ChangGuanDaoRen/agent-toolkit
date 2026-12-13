// 验收模板：五类齐全、步骤引用正确、未知类型报错；validateProgram 会提醒「先验收再交付」。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-accept-'));
process.env.MY_WORKSHOP_DATA_DIR = root;
after(async () => { await fs.rm(root, { recursive: true, force: true }).catch(() => {}); });

const { listAcceptanceTemplates, buildAcceptanceSteps } = await import('../src/core/acceptance.mjs');
const service = await import('../src/core/service.mjs');

test('五类模板：每类都有可判的 rubric 与机械检查', () => {
  const templates = listAcceptanceTemplates();
  assert.deepEqual(templates.map((item) => item.id).sort(), ['code', 'data', 'document', 'image', 'literature']);
  for (const item of templates) {
    assert.ok(item.rubric.length >= 4, `${item.id} 至少四条可判标准`);
    assert.ok(item.checks.length >= 1, `${item.id} 至少一项机械检查`);
  }
});

test('拼装步骤：verify 在前、judge 在后，引用成品字段；图片可用 base64', () => {
  const out = buildAcceptanceSteps({ type: 'literature', subjectRef: '$steps.draft.output.text', referenceRef: '$steps.read.output.text' });
  assert.equal(out.template, 'literature');
  assert.equal(out.steps[0].capability, 'verify-data');
  assert.equal(out.steps[0].input.text, '$steps.draft.output.text');
  assert.equal(out.steps[1].capability, 'judge');
  assert.equal(out.steps[1].input.subject, '$steps.draft.output.text');
  assert.equal(out.steps[1].input.reference, '$steps.read.output.text');
  assert.ok(out.steps[1].input.rubric.length >= 4);
  const image = buildAcceptanceSteps({ type: 'image', subjectRef: '$steps.draw.output.svg', field: 'base64' });
  assert.equal(image.steps[0].input.base64, '$steps.draw.output.svg');
  assert.equal(image.steps[0].input.text, undefined);
  assert.throws(() => buildAcceptanceSteps({ type: 'poem', subjectRef: 'x' }), /ACCEPTANCE_UNKNOWN:poem/);
  assert.throws(() => buildAcceptanceSteps({ type: 'code' }), /ACCEPTANCE_SUBJECT_REQUIRED/);
});

test('validateProgram：commit 之前没有 verify 会提醒，有了就不提醒', () => {
  const withoutVerify = service.validateProgram({ id: 'p1', steps: [
    { id: 'd', capability: 'draft', input: { materials: 'm' } },
    { id: 'p', capability: 'promote-file', input: { path: '$steps.d.output.text', name: 'a.txt' } },
  ] });
  assert.equal(withoutVerify.warnings?.[0]?.code, 'COMMIT_BEFORE_VERIFY');
  const withVerify = service.validateProgram({ id: 'p2', steps: [
    { id: 'd', capability: 'draft', input: { materials: 'm' } },
    { id: 'j', capability: 'judge', input: { subject: '$steps.d.output.text', rubric: ['首句给结论'] } },
    { id: 'p', capability: 'promote-file', input: { path: '$steps.d.output.text', name: 'a.txt' } },
  ] });
  assert.equal(withVerify.warnings, undefined);
});
