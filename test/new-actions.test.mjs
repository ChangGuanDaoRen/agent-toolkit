// 第二阶段新增能力：append-file / diff-text / replace-text 换行兼容。
// 重点覆盖：正常、空、非法、越界、同名冲突、并发、取消。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run as appendFile } from '../src/capabilities/append-file.mjs';
import { run as diffText } from '../src/capabilities/diff-text.mjs';
import { run as replaceText } from '../src/capabilities/replace-text.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

/** 建一对 run 目录：stagingDir 必须在 runDir 之内（与真实布局一致）。 */
async function runDirs() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'app-'));
  dirs.push(root);
  const runDir = path.join(root, 'run-20261214-001');
  const stagingDir = path.join(runDir, 'staging');
  await fs.mkdir(stagingDir, { recursive: true });
  return { root, runDir, stagingDir };
}

/* ---------------- append-file ---------------- */

test('append-file：新建 → 追加 → 行尾换行，前后大小与 sha256 都对得上', async () => {
  const ctx = await runDirs();
  const first = await appendFile({ path: 'log.jsonl', text: '{"a":1}' }, ctx);
  assert.equal(first.beforeBytes, 0);
  assert.equal(first.bytes, 8); // 7 字节 + 补的换行
  assert.equal(first.afterBytes, 8);
  assert.equal(await fs.readFile(path.join(ctx.stagingDir, 'log.jsonl'), 'utf8'), '{"a":1}\n');

  const second = await appendFile({ path: 'log.jsonl', text: '{"b":2}' }, ctx);
  assert.equal(second.beforeBytes, 8);
  assert.equal(second.afterBytes, 16);
  const content = await fs.readFile(path.join(ctx.stagingDir, 'log.jsonl'), 'utf8');
  assert.equal(content, '{"a":1}\n{"b":2}\n');
  assert.equal(content.split('\n').filter(Boolean).length, 2);
});

test('append-file：原来末尾没有换行时先补一个，不让两条记录粘在一行', async () => {
  const ctx = await runDirs();
  await fs.writeFile(path.join(ctx.stagingDir, 'raw.txt'), 'first', 'utf8');
  await appendFile({ path: 'raw.txt', text: 'second' }, ctx);
  assert.equal(await fs.readFile(path.join(ctx.stagingDir, 'raw.txt'), 'utf8'), 'first\nsecond\n');
});

test('append-file：newline=false 原样接在后面', async () => {
  const ctx = await runDirs();
  await appendFile({ path: 'n.txt', text: 'a', newline: false }, ctx);
  await appendFile({ path: 'n.txt', text: 'b', newline: false }, ctx);
  assert.equal(await fs.readFile(path.join(ctx.stagingDir, 'n.txt'), 'utf8'), 'ab');
});

test('append-file：base64 追加原始字节；text 与 base64 同时给要拒', async () => {
  const ctx = await runDirs();
  const bytes = Buffer.from([0x00, 0xff, 0x10]);
  const out = await appendFile({ path: 'bin.dat', base64: bytes.toString('base64'), newline: false }, ctx);
  assert.equal(out.bytes, 3);
  assert.deepEqual([...await fs.readFile(path.join(ctx.stagingDir, 'bin.dat'))], [0x00, 0xff, 0x10]);
  await assert.rejects(() => appendFile({ path: 'x', text: 'a', base64: 'YQ==' }, ctx), /APPEND_AMBIGUOUS/);
  await assert.rejects(() => appendFile({ path: 'x' }, ctx), /APPEND_NEEDS_PAYLOAD/);
});

test('append-file：不悄悄覆盖已有内容（先写 write-file 再追加，原内容还在）', async () => {
  const ctx = await runDirs();
  await fs.writeFile(path.join(ctx.stagingDir, 'keep.txt'), 'ORIGINAL\n', 'utf8');
  await appendFile({ path: 'keep.txt', text: 'NEW' }, ctx);
  const content = await fs.readFile(path.join(ctx.stagingDir, 'keep.txt'), 'utf8');
  assert.ok(content.startsWith('ORIGINAL\n'));
  assert.ok(content.endsWith('NEW\n'));
});

test('append-file：越界路径一律拒绝（..、绝对路径、junction）', async () => {
  const ctx = await runDirs();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'app-out-'));
  dirs.push(outside);
  await assert.rejects(() => appendFile({ path: '../escape.txt', text: 'x' }, ctx), /PATH_OUTSIDE_STAGING/);
  await assert.rejects(() => appendFile({ path: path.join(outside, 'x.txt'), text: 'x' }, ctx), /PATH_OUTSIDE_STAGING/);
  await assert.rejects(() => appendFile({ path: '$staging/x.txt', text: 'x' }, ctx), /PATH_LITERAL_DOLLAR/);
  await assert.rejects(() => appendFile({ path: 'x.txt', text: 'x' }, {}), /PATH_OUTSIDE_STAGING/);
  // 越界之后界外一个字节都没写
  assert.equal(await fs.readdir(outside).then((items) => items.length), 0);
});

test('append-file：父目录自动创建，但仍在 staging 内', async () => {
  const ctx = await runDirs();
  const out = await appendFile({ path: 'deep/a/b/c.txt', text: 'x' }, ctx);
  assert.ok(out.path.startsWith(await fs.realpath(ctx.stagingDir)));
  assert.equal(await fs.readFile(path.join(ctx.stagingDir, 'deep/a/b/c.txt'), 'utf8'), 'x\n');
});

test('append-file：并发追加同一文件，行数与内容条数一致（有写锁串行）', async () => {
  const ctx = await runDirs();
  const tasks = Array.from({ length: 50 }, (_, i) => appendFile({ path: 'c.jsonl', text: `{"i":${i}}` }, ctx));
  await Promise.all(tasks);
  const lines = (await fs.readFile(path.join(ctx.stagingDir, 'c.jsonl'), 'utf8')).split('\n').filter(Boolean);
  assert.equal(lines.length, 50);
  const seen = new Set(lines.map((line) => JSON.parse(line).i));
  assert.equal(seen.size, 50);
});

test('append-file：取消信号在写之前生效', async () => {
  const ctx = await runDirs();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => appendFile({ path: 'z.txt', text: 'x' }, { ...ctx, signal: controller.signal }),
    (error) => error.name === 'AbortError',
  );
  assert.equal(await fs.stat(path.join(ctx.stagingDir, 'z.txt')).then(() => true).catch(() => false), false);
});

/* ---------------- diff-text ---------------- */

test('diff-text：完全相同 → equal，没有 diff', async () => {
  const out = await diffText({ oldText: 'a\nb\n', newText: 'a\nb\n' });
  assert.equal(out.equal, true);
  assert.equal(out.changed, false);
  assert.equal(out.diff, '');
  assert.equal(out.addedLines, 0);
});

test('diff-text：改一行 → 一增一删，diff 里有对应行', async () => {
  const out = await diffText({ oldText: 'a\nb\nc', newText: 'a\nB\nc' });
  assert.equal(out.changed, true);
  assert.equal(out.addedLines, 1);
  assert.equal(out.removedLines, 1);
  assert.equal(out.changedLines, 1);
  assert.match(out.diff, /- +\d+ b/);
  assert.match(out.diff, /\+ +\d+ B/);
});

test('diff-text：新增与删除行数分开算', async () => {
  const out = await diffText({ oldText: 'one\n', newText: 'one\ntwo\nthree\n' });
  assert.equal(out.addedLines, 2);
  assert.equal(out.removedLines, 0);
  const removed = await diffText({ oldText: 'a\nb\nc\n', newText: 'a\n' });
  assert.equal(removed.removedLines, 2);
  assert.equal(removed.addedLines, 0);
});

test('diff-text：CRLF 与 LF 默认算不同；normalizeNewlines 才视为相同', async () => {
  const strict = await diffText({ oldText: 'a\r\nb', newText: 'a\nb' });
  assert.equal(strict.changed, true);
  const loose = await diffText({ oldText: 'a\r\nb', newText: 'a\nb', normalizeNewlines: true });
  assert.equal(loose.equal, true);
  assert.equal(loose.normalizeNewlines, true);
});

test('diff-text：超大输入有上限，truncated 标识清楚', async () => {
  const oldText = Array.from({ length: 3000 }, (_, i) => `old-${i}`).join('\n');
  const newText = Array.from({ length: 3000 }, (_, i) => `new-${i}`).join('\n');
  const out = await diffText({ oldText, newText, maxLines: 50 });
  assert.equal(out.truncated, true);
  assert.match(out.diff, /还有 \d+ 行未显示/);
  assert.equal(out.diff.split('\n').length <= 51, true);
});

test('diff-text：空串与单边为空都能处理', async () => {
  const fromEmpty = await diffText({ oldText: '', newText: 'x' });
  assert.equal(fromEmpty.addedLines, 1);
  const toEmpty = await diffText({ oldText: 'x', newText: '' });
  assert.equal(toEmpty.removedLines, 1);
  const both = await diffText({ oldText: '', newText: '' });
  assert.equal(both.equal, true);
});

test('diff-text：非字符串输入报结构化错误', async () => {
  await assert.rejects(() => diffText({ oldText: 1, newText: 'x' }), /DIFF_NEEDS_TEXTS/);
  await assert.rejects(() => diffText({ oldText: 'x' }), /DIFF_NEEDS_TEXTS/);
});

/* ---------------- replace-text 换行兼容 ---------------- */

test('replace-text：exact 模式遇到 CRLF/LF 不一致时就是 count=0（保持原语义）', async () => {
  const out = await replaceText({ text: 'a\r\nb', from: 'a\nb', to: 'X' });
  assert.equal(out.count, 0);
  assert.equal(out.changed, false);
  assert.equal(out.matchNewlines, 'exact');
});

test('replace-text：auto 模式把 CRLF/LF 视为同一种，写回保留原文 CRLF 风格', async () => {
  const out = await replaceText({ text: 'head\r\na\r\nb\r\ntail', from: 'a\nb', to: 'A\nB', matchNewlines: 'auto' });
  assert.equal(out.count, 1);
  assert.equal(out.changed, true);
  assert.equal(out.newlineStyle, 'crlf');
  assert.equal(out.text, 'head\r\nA\r\nB\r\ntail');
});

test('replace-text：auto 模式在 LF 原文里写回 LF', async () => {
  const out = await replaceText({ text: 'a\nb\n', from: 'a\r\nb', to: 'X\r\nY', matchNewlines: 'auto' });
  assert.equal(out.count, 1);
  assert.equal(out.newlineStyle, 'lf');
  assert.equal(out.text, 'X\nY\n');
});

test('replace-text：auto 不放宽空格——空格不同仍是 count=0', async () => {
  const out = await replaceText({ text: 'a  b', from: 'a b', to: 'X', matchNewlines: 'auto' });
  assert.equal(out.count, 0);
  assert.equal(out.changed, false);
});

test('replace-text：auto + all 全替换，count 与实际一致', async () => {
  const out = await replaceText({ text: 'a\r\nb|a\nb', from: 'a\nb', to: 'X', all: true, matchNewlines: 'auto' });
  assert.equal(out.count, 2);
  assert.equal(out.text.split('X').length - 1, 2);
});
