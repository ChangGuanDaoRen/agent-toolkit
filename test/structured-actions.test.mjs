// 结构化数据能力：json-get / json-set / csv-parse / csv-build / array-transform。
// 重点覆盖：JSON Pointer 与点路径、非法 JSON、路径不存在、数组越界、操作类型约束、
// CSV 引号/换行/BOM/空值/列数不一致、数组过滤排序去重投影、禁止表达式。
import test from 'node:test';
import assert from 'node:assert/strict';
import { runGet as jsonGet, runSet as jsonSet } from '../src/capabilities/json.mjs';
import { runParse as csvParse, runBuild as csvBuild } from '../src/capabilities/csv.mjs';
import { run as arrayTransform } from '../src/capabilities/array-transform.mjs';

/* ---------- json-get ---------- */

test('json-get：JSON Pointer 与点路径都能取值，含数组下标', async () => {
  const json = JSON.stringify({ a: { b: [{ c: 1 }, { c: 2 }] }, name: 'x' });
  assert.equal((await jsonGet({ json, path: '/a/b/1/c' })).value, 2);
  assert.equal((await jsonGet({ json, path: 'a.b.0.c' })).value, 1);
  assert.equal((await jsonGet({ json, path: 'name' })).value, 'x');
  // 空路径取整棵树
  assert.deepEqual((await jsonGet({ json, path: '' })).value, JSON.parse(json));
});

test('json-get：非法 JSON、路径不存在、数组越界都给结构化错误', async () => {
  await assert.rejects(() => jsonGet({ json: '{bad', path: 'a' }), /JSON_INVALID/);
  await assert.rejects(() => jsonGet({ json: '{"a":1}', path: 'b' }), /JSON_PATH_MISSING/);
  await assert.rejects(() => jsonGet({ json: '{"a":[1]}', path: 'a.5' }), /JSON_PATH_MISSING/);
  await assert.rejects(() => jsonGet({ path: 'a' }), /JSON_NO_INPUT/);
});

/* ---------- json-set ---------- */

test('json-set：set 改已有值，create 新建，delete 删除', async () => {
  const json = JSON.stringify({ a: 1, list: [10, 20] });
  const setOut = await jsonSet({ json, path: 'a', op: 'set', value: 2 });
  assert.equal(JSON.parse(setOut.json).a, 2);
  const createOut = await jsonSet({ json, path: 'b', op: 'create', value: 'new' });
  assert.equal(JSON.parse(createOut.json).b, 'new');
  const delOut = await jsonSet({ json, path: 'a', op: 'delete' });
  assert.equal('a' in JSON.parse(delOut.json), false);
  // 数组元素按 set 改、按 delete 删
  const arrSet = await jsonSet({ json, path: 'list.0', op: 'set', value: 99 });
  assert.deepEqual(JSON.parse(arrSet.json).list, [99, 20]);
  const arrDel = await jsonSet({ json, path: 'list.0', op: 'delete' });
  assert.deepEqual(JSON.parse(arrDel.json).list, [20]);
});

test('json-set：set 不新建、create 不覆盖、delete 不存在都报错', async () => {
  const json = '{"a":1}';
  await assert.rejects(() => jsonSet({ json, path: 'b', op: 'set', value: 1 }), /JSON_PATH_MISSING/);
  await assert.rejects(() => jsonSet({ json, path: 'a', op: 'create', value: 1 }), /JSON_PATH_EXISTS/);
  await assert.rejects(() => jsonSet({ json, path: 'b', op: 'delete' }), /JSON_PATH_MISSING/);
  // set 加 allowCreate 才允许新建
  const ok = await jsonSet({ json, path: 'b', op: 'set', value: 1, allowCreate: true });
  assert.equal(JSON.parse(ok.json).b, 1);
});

test('json-set：op 必须显式、不能整树替换、越界不能写', async () => {
  const json = '{"a":1}';
  await assert.rejects(() => jsonSet({ json, path: 'a', value: 2 }), /JSON_OP_INVALID/);
  await assert.rejects(() => jsonSet({ json, path: 'a', op: 'replace', value: 2 }), /JSON_OP_INVALID/);
  await assert.rejects(() => jsonSet({ json, path: '', op: 'delete' }), /JSON_PATH_REQUIRED/);
  await assert.rejects(() => jsonSet({ json: '{"a":[1]}', path: 'a.9', op: 'create', value: 1 }), /JSON_INDEX_OUT_OF_RANGE/);
  await assert.rejects(() => jsonSet({ json: '{"a":[1]}', path: 'a.x', op: 'set', value: 1 }), /JSON_PATH_INVALID/);
});

test('json-set：valueJson=true 时能写对象/数组/数字/布尔', async () => {
  const out = await jsonSet({ json: '{"a":1}', path: 'a', op: 'set', value: '{"x":true,"y":[1,2]}', valueJson: true });
  assert.deepEqual(JSON.parse(out.json).a, { x: true, y: [1, 2] });
  // 默认按字面值：字符串就是字符串
  const literal = await jsonSet({ json: '{"a":1}', path: 'a', op: 'set', value: '123' });
  assert.equal(JSON.parse(literal.json).a, '123');
});

/* ---------- csv-parse ---------- */

test('csv-parse：字段内逗号、引号转义、字段内换行都正确', async () => {
  const text = 'name,note\n"张三","说：""你好"""\n"李四","第一行\n第二行"';
  const out = await csvParse({ text });
  assert.deepEqual(out.header, ['name', 'note']);
  assert.equal(out.rowCount, 2);
  assert.equal(out.rows[0].note, '说："你好"');
  assert.equal(out.rows[1].note, '第一行\n第二行');
  assert.equal(out.consistent, true);
});

test('csv-parse：BOM、CRLF、空值、列数不一致都如实处理', async () => {
  const text = '\ufeffa,b,c\r\n1,,3\r\n4,5\r\n';
  const out = await csvParse({ text });
  assert.equal(out.hadBom, true);
  assert.deepEqual(out.header, ['a', 'b', 'c']);
  assert.equal(out.rows[0].b, '');
  assert.equal(out.rows[1].c, '');
  assert.equal(out.consistent, false);
  assert.equal(out.raggedRows, 1);
});

test('csv-parse：header=false 时第一行也是数据；分隔符可换', async () => {
  const out = await csvParse({ text: 'x;y\n1;2', delimiter: ';', header: false });
  assert.deepEqual(out.header, []);
  assert.equal(out.rowCount, 2);
  assert.deepEqual(out.rows[0], ['x', 'y']);
});

test('csv-parse：空文本返回空表而不是报错', async () => {
  const out = await csvParse({ text: '' });
  assert.equal(out.rowCount, 0);
  assert.deepEqual(out.header, []);
  await assert.rejects(() => csvParse({}), /CSV_NO_TEXT/);
});

/* ---------- csv-build ---------- */

test('csv-build：二维数组与对象数组都能生成，需要时加引号', async () => {
  const grid = await csvBuild({ rows: [['a', 'b'], [1, 'x,y']] });
  assert.equal(grid.text, 'a,b\n1,"x,y"');
  const objectRows = await csvBuild({ rows: [{ n: '张三', note: '含"引号"' }], columns: ['n', 'note'] });
  assert.equal(objectRows.text, 'n,note\n张三,"含""引号"""');
});

test('csv-build：bom 选项与往返一致（build → parse）', async () => {
  const built = await csvBuild({ rows: [{ a: '带,逗号', b: '换\n行' }], bom: true });
  assert.equal(built.text.startsWith('\ufeff'), true);
  const parsed = await csvParse({ text: built.text });
  assert.equal(parsed.rows[0].a, '带,逗号');
  assert.equal(parsed.rows[0].b, '换\n行');
  await assert.rejects(() => csvBuild({}), /CSV_BUILD_NO_ROWS/);
});

/* ---------- array-transform ---------- */

const ROWS = [
  { name: '张三', score: 88, city: '北京' },
  { name: '李四', score: 95, city: '上海' },
  { name: '张三', score: 70, city: '北京' },
  { name: '王五', score: 95, city: '上海' },
];

test('array-transform：filter 支持 eq/gt/contains/any', async () => {
  assert.equal((await arrayTransform({ rows: ROWS, filter: { field: 'score', op: 'gt', value: 90 } })).count, 2);
  assert.equal((await arrayTransform({ rows: ROWS, filter: { field: 'name', op: 'eq', value: '张三' } })).count, 2);
  assert.equal((await arrayTransform({ rows: ROWS, filter: { field: 'city', op: 'contains', value: '海' } })).count, 2);
  const any = await arrayTransform({ rows: ROWS, filter: { any: [{ field: 'score', op: 'eq', value: 70 }, { field: 'city', op: 'eq', value: '北京' }] } });
  assert.equal(any.count, 2);
});

test('array-transform：sort 稳定、支持 desc；数字按数值不是字典序', async () => {
  const asc = await arrayTransform({ rows: [{ v: 2 }, { v: 10 }, { v: 1 }], sort: 'v' });
  assert.deepEqual(asc.rows.map((row) => row.v), [1, 2, 10]);
  const desc = await arrayTransform({ rows: [{ v: 2 }, { v: 10 }, { v: 1 }], sort: { field: 'v', order: 'desc' } });
  assert.deepEqual(desc.rows.map((row) => row.v), [10, 2, 1]);
  // 同值保持原顺序
  const stable = await arrayTransform({ rows: [{ k: 1, i: 'a' }, { k: 1, i: 'b' }], sort: 'k' });
  assert.deepEqual(stable.rows.map((row) => row.i), ['a', 'b']);
});

test('array-transform：dedupe 按字段或整条', async () => {
  const byField = await arrayTransform({ rows: ROWS, dedupe: 'name' });
  assert.deepEqual(byField.rows.map((row) => row.name), ['张三', '李四', '王五']);
  const whole = await arrayTransform({ rows: [{ a: 1 }, { a: 1 }, { a: 2 }], dedupe: { field: '' } });
  assert.equal(whole.count, 2);
});

test('array-transform：select 投影字段，limit 显式截断，全部操作记在 applied', async () => {
  const out = await arrayTransform({ rows: ROWS, select: ['name', 'score'], limit: 2 });
  assert.deepEqual(out.rows, [{ name: '张三', score: 88 }, { name: '李四', score: 95 }]);
  assert.deepEqual(out.applied.map((item) => item.op), ['select', 'limit']);
});

test('array-transform：不用 eval，非法操作符与表达式都被拒', async () => {
  await assert.rejects(() => arrayTransform({ rows: ROWS, filter: { field: 'score', op: 'eval', value: 'x=>x' } }), /ARRAY_BAD_OPERATOR/);
  await assert.rejects(() => arrayTransform({ rows: ROWS, filter: { field: 'score', op: 'gt', fn: 'x=>x' } }), /ARRAY_BAD_OPERATOR|ARRAY_BAD_CONDITION/);
  await assert.rejects(() => arrayTransform({}), /ARRAY_NO_ROWS/);
  // condition 不是对象
  await assert.rejects(() => arrayTransform({ rows: ROWS, filter: 'score>90' }), /ARRAY_BAD_CONDITION/);
});

test('array-transform：空数组原样返回', async () => {
  const out = await arrayTransform({ rows: [], sort: 'x', dedupe: 'x', select: ['x'] });
  assert.deepEqual(out.rows, []);
  assert.equal(out.count, 0);
});
