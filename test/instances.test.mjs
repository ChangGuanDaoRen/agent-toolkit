// 实例（use）展开：以前只有 MCP 的 run_inline 会展开，文件里的工序写 use 会被当「缺 capability」拒掉。
// 现在展开放进核心（src/core/instances.mjs），这里盯住三件事：合并顺序、能不能从实例取 capability、
// 以及实例名不存在时报的错里有没有告诉人去哪个文件放实例。
import test from 'node:test';
import assert from 'node:assert/strict';
import { expandInstances, instancesFiles } from '../src/core/instances.mjs';
import { normalizeProgram, registerCapability } from '../src/core/registry.mjs';

// 这个测试文件不加载 service（那会顺带扫一遍 programs/），所以自己登记一个够用的能力，
// 让 normalizeProgram 的「capability 必须已注册」这一关过得去。
registerCapability('verify-number', {
  id: 'verify-number',
  boundary: 'verify',
  effect: 'pure',
  reversible: true,
  writes: false,
  run: async () => ({}),
});

const INSTANCES = {
  '提炼-教材条款': { capability: 'extract', input: { focus: '只提炼教材条款', maxPoints: 12 } },
  '验收-实验数据': { capability: 'verify-number', input: { min: 0, max: 100 } },
};

test('expandInstances：实例给 capability 与 input，步骤里的同名参数覆盖实例', () => {
  const steps = [{ id: 'a', use: '提炼-教材条款', input: { maxPoints: 3 } }];
  const [step] = expandInstances(steps, INSTANCES);
  assert.equal(step.capability, 'extract');
  assert.equal(step.input.maxPoints, 3);
  assert.equal(step.input.focus, '只提炼教材条款');
  assert.equal(step.use, undefined);
  // 原始步骤不动：展开是纯函数，别把调用方传进来的对象改掉
  assert.equal(steps[0].use, '提炼-教材条款');
  assert.equal(steps[0].capability, undefined);
});

test('expandInstances：步骤自己写了 capability 时以步骤为准', () => {
  const [step] = expandInstances([{ id: 'a', use: '提炼-教材条款', capability: 'judge' }], INSTANCES);
  assert.equal(step.capability, 'judge');
});

test('expandInstances：实例名不存在时把可放实例的文件路径写进错误', () => {
  assert.throws(() => expandInstances([{ id: 'a', use: '没有这个' }], INSTANCES), (error) => {
    assert.match(error.message, /^INSTANCE_NOT_FOUND:没有这个/);
    assert.ok(error.message.includes('instances.json'));
    return true;
  });
  assert.ok(instancesFiles().length >= 1);
});

test('normalizeProgram：文件工序里的 use 也能走通（以前只有内联程序能）', () => {
  const program = normalizeProgram('demo', { title: '演示' }, { steps: [{ id: 'c', use: '验收-实验数据' }] }, INSTANCES);
  assert.equal(program.steps[0].capability, 'verify-number');
  assert.deepEqual(program.steps[0].input, { min: 0, max: 100 });
});

test('normalizeProgram：没给实例表时写了 use 会被明确拒绝，不是含糊的「缺 capability」', () => {
  assert.throws(() => normalizeProgram('demo', {}, { steps: [{ id: 'c', use: '验收-实验数据' }] }), /INSTANCE_NOT_FOUND/);
});
