// list 的可发现性护栏：每个能力都必须能通过 list 说清「干什么、写不写、边界是什么」。
// 为什么值得单测：新能力最容易只加代码不加说明，Agent 只能读 schema 猜用途，
// 结果就是「有工具但不会用」，或者用错 boundary。这类缺失不会自己报错，只会悄悄退化。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as service from '../src/core/service.mjs';

const BOUNDARIES = new Set(['observe', 'transform', 'produce', 'verify', 'commit', 'organize']);
const EFFECTS = new Set(['pure', 'fs', 'net']);

test('每个能力在 list 摘要里都有一句话，且带 boundary/effect/writes', () => {
  const all = service.describeAll('summary');
  const ids = [...all.functions, ...all.builtins].map((item) => item.id);
  assert.ok(ids.length >= 25, `能力总数异常：${ids.length}`);
  assert.equal(all.capabilities.length, ids.length, 'capabilities 统一视图应与 functions+builtins 等量');
  for (const item of [...all.functions, ...all.builtins]) {
    assert.ok(typeof item.summary === 'string' && item.summary.trim() !== '', `${item.id} 缺摘要`);
    assert.ok(item.needs.length > 0, `${item.id} 至少要有必填输入（或说明不需要）`);
    assert.ok(item.gives.length > 0, `${item.id} 要说明输出字段`);
  }

  const full = service.describeAll('full');
  for (const item of [...full.functions, ...full.builtins]) {
    assert.ok(BOUNDARIES.has(item.boundary), `${item.id} boundary=${item.boundary}`);
    assert.ok(EFFECTS.has(item.effect), `${item.id} effect=${item.effect}`);
    assert.equal(typeof item.writes, 'boolean', `${item.id} 必须声明 writes`);
    assert.equal(typeof item.reversible, 'boolean', `${item.id} 必须声明 reversible`);
    // 写不写必须与 boundary 自洽（policy 也会拦，这里提前给一条可读断言）
    const shouldWrite = ['produce', 'commit', 'organize'].includes(item.boundary);
    assert.equal(item.writes, shouldWrite, `${item.id}：${item.boundary} 的 writes 应为 ${shouldWrite}`);
  }
});

test('单个能力可查（list {id} 的等价调用）：说明与 schema 都在', () => {
  // 旧 ID 通过别名解析到规范 ID；规范 ID 直接查也认
  for (const id of ['list-dir', 'extract-document', 'append-file', 'diff-text', 'json-set', 'csv-parse', 'array-transform', 'move-path', 'delete-path', 'restore-path']) {
    const one = service.describeOne(id);
    assert.ok(one.legacyIds.includes(id), `${id} 应作为 legacyIds 保留`);
    assert.equal(one.id, service.describeOne(one.id).id);
    assert.ok(one.summary.trim() !== '', `${id} 单查也要有摘要`);
    assert.ok(Object.keys(one.inputSchema?.properties ?? {}).length > 0, `${id} 要有输入 schema`);
    assert.ok(Object.keys(one.outputSchema?.properties ?? {}).length > 0, `${id} 要有输出 schema`);
  }
});
