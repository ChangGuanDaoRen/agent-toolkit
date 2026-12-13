// 工序输入推断：从步骤里的 $input.* 反推表单字段，以及「看着像数字」的判断。
// 这两个函数决定面板给人显示表单还是一整段 JSON，写错了人就得手抄 JSON，所以单独测。
import test from 'node:test';
import assert from 'node:assert/strict';
import { collectInputKeys, guessType, describeInputs } from '../src/core/program-inputs.mjs';

test('collectInputKeys：按出现顺序、同一个键只出现一次', () => {
  const steps = [
    { id: 'a', capability: 'read-file', input: { path: '$input.from' } },
    { id: 'b', capability: 'promote-file', input: { path: '$input.to', name: '$input.to' } },
  ];
  assert.deepEqual(collectInputKeys(steps), [{ key: 'from', nested: false }, { key: 'to', nested: false }]);
});

test('collectInputKeys：嵌套字段标 nested，$steps / $item 不算程序输入', () => {
  const steps = [
    { id: 'a', capability: 'draft', input: { materials: '$input.limit.total', other: '$steps.a.output.text', item: '$item.name' } },
    { id: 'b', capability: 'extract', input: {}, map: '$input.items' },
  ];
  assert.deepEqual(collectInputKeys(steps), [
    { key: 'limit', nested: true },
    { key: 'items', nested: false },
  ]);
});

test('guessType：上次跑过的真实类型优先', () => {
  assert.equal(guessType('materials', { materials: '正文' }), 'string');
  assert.equal(guessType('items', { items: ['a'] }), 'array');
  assert.equal(guessType('maxPoints', { maxPoints: 6 }), 'number');
  assert.equal(guessType('flag', { flag: true }), 'boolean');
});

test('guessType：没跑过时按名字猜，skeleton 这类词不能被当成数字', () => {
  assert.equal(guessType('maxChars'), 'number');
  assert.equal(guessType('maxPoints'), 'number');
  assert.equal(guessType('width'), 'number');
  assert.equal(guessType('totalChars'), 'number');
  assert.equal(guessType('skeleton'), 'string');
  assert.equal(guessType('session'), 'string');
  assert.equal(guessType('admin'), 'string');
});

test('describeInputs：带上最近一次的输入值，供「沿用上次」', () => {
  const steps = [{ id: 'a', capability: 'read-file', input: { path: '$input.from' } }];
  assert.deepEqual(describeInputs(steps, { from: 'C:/agent/x.txt' }), [
    { key: 'from', nested: false, type: 'string', value: 'C:/agent/x.txt', description: '', required: false },
  ]);
});

test('describeInputs：整值透传时取能力合同的说明与必填', () => {
  const lookup = (capability, field) => {
    if (capability === 'read-file' && field === 'path') return { type: 'string', description: '要读的绝对路径', required: true };
    if (capability === 'draft' && field === 'maxChars') return { type: 'number', description: '篇幅上限', required: false };
    return null;
  };
  const steps = [
    { id: 'read', capability: 'read-file', input: { path: '$input.from' } },
    { id: 'draft', capability: 'draft', input: { materials: '$input.materials', maxChars: '$input.maxChars' } },
  ];
  const fields = describeInputs(steps, {}, lookup);
  const byKey = Object.fromEntries(fields.map((field) => [field.key, field]));
  assert.equal(byKey.from.required, true);
  assert.equal(byKey.from.description, '要读的绝对路径');
  assert.equal(byKey.maxChars.type, 'number');
  assert.equal(byKey.maxChars.description, '篇幅上限');
  // materials 在这一步是整值透传，但契约里没登记说明 → 至少必填要能判出来
  assert.equal(byKey.materials.required, false);
});

test('describeInputs：塞在容器里的间接引用不借用容器的说明，类型仍按名字猜', () => {
  const lookup = (capability, field) => (field === 'vars' ? { type: 'object', description: '模板变量', required: true } : null);
  const steps = [{ id: 'x', capability: 'fill-template', input: { vars: { material: '$input.textbook' } } }];
  const [field] = describeInputs(steps, {}, lookup);
  assert.equal(field.key, 'textbook');
  assert.equal(field.description, '');
  assert.equal(field.required, false);
});

test('describeInputs：map 的输入认成数组且必填', () => {
  const steps = [{ id: 'm', capability: 'replace-text', input: { text: '$steps.r.output.text' }, map: '$input.items' }];
  const [field] = describeInputs(steps, {}, null);
  assert.equal(field.key, 'items');
  assert.equal(field.type, 'array');
  assert.equal(field.required, true);
});
