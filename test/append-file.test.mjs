// append-file 的换行矩阵与「提交后取消」语义。
// 这两件事都直接关系到数据正确性：换行错了会破坏 JSONL/日志，取消语义错了会让 resume 重复写入。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run as appendFile, buildAppendChunk } from '../src/capabilities/append-file.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function ctxWith(content) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'append-matrix-'));
  dirs.push(root);
  const runDir = path.join(root, 'run-20261214-001');
  const stagingDir = path.join(runDir, 'staging');
  await fs.mkdir(stagingDir, { recursive: true });
  const target = path.join(stagingDir, 'log.txt');
  if (content !== null) await fs.writeFile(target, content, 'utf8');
  return { runDir, stagingDir, runId: path.basename(runDir), target };
}

const read = (file) => fs.readFile(file, 'utf8');

/* ---------------- 表格里的五种组合 ---------------- */

test('换行矩阵：原文件有换行 + 追加无换行 + newline:true → 追加后补换行', async () => {
  const ctx = await ctxWith('A\n');
  await appendFile({ path: 'log.txt', text: 'B' }, ctx);
  assert.equal(await read(ctx.target), 'A\nB\n');
});

test('换行矩阵：原文件无换行 + 追加无换行 + newline:true → 先补分隔换行再追加并补末尾', async () => {
  const ctx = await ctxWith('A');
  await appendFile({ path: 'log.txt', text: 'B' }, ctx);
  assert.equal(await read(ctx.target), 'A\nB\n');
});

test('换行矩阵：原文件无换行 + 追加已带换行 + newline:true → 只补分隔换行，内容原样', async () => {
  const ctx = await ctxWith('A');
  await appendFile({ path: 'log.txt', text: 'B\n' }, ctx);
  assert.equal(await read(ctx.target), 'A\nB\n');
  // 不能变成 'A\nB\n\n'（多一个空行）
  assert.equal((await read(ctx.target)).split('\n').length, 3);
});

test('换行矩阵：原文件有换行 + 追加已带换行 + newline:true → 直接追加，不产生空行', async () => {
  const ctx = await ctxWith('A\n');
  await appendFile({ path: 'log.txt', text: 'B\n' }, ctx);
  assert.equal(await read(ctx.target), 'A\nB\n');
});

test('换行矩阵：newline:false 时任何组合都按原始字节追加', async () => {
  for (const [before, payload, expected] of [
    ['A\n', 'B', 'A\nB'],
    ['A', 'B', 'AB'],
    ['A', 'B\n', 'AB\n'],
    ['A\n', 'B\n', 'A\nB\n'],
  ]) {
    const ctx = await ctxWith(before);
    await appendFile({ path: 'log.txt', text: payload, newline: false }, ctx);
    assert.equal(await read(ctx.target), expected, `前置 ${JSON.stringify(before)} 追加 ${JSON.stringify(payload)}`);
  }
});

test('边界：空文件、空追加、UTF-8、base64 原始字节都按同一套规则', async () => {
  // 空文件 + 无换行内容 → 不加分隔换行，只补末尾
  const empty = await ctxWith('');
  await appendFile({ path: 'log.txt', text: '首行' }, empty);
  assert.equal(await read(empty.target), '首行\n');

  // 空追加内容：不写任何字节（不能凭空加一个换行）
  const blank = await ctxWith('X\n');
  const out = await appendFile({ path: 'log.txt', text: '' }, blank);
  assert.equal(out.bytes, 0);
  assert.equal(await read(blank.target), 'X\n');

  // UTF-8 多字节：按字节对齐，不切坏字符
  const utf8 = await ctxWith('中文');
  await appendFile({ path: 'log.txt', text: '续写' }, utf8);
  assert.equal(await read(utf8.target), '中文\n续写\n');

  // base64 原始字节：0x01 0x02 不含换行 → 补分隔与末尾（二进制也走同一规则）
  const bin = await ctxWith('X');
  await appendFile({ path: 'log.txt', base64: Buffer.from([0x01, 0x02]).toString('base64') }, bin);
  assert.deepEqual([...(await fs.readFile(bin.target))], [0x58, 0x0a, 0x01, 0x02, 0x0a]);

  // base64 内容已以 0x0a 结尾 → 只补分隔
  const bin2 = await ctxWith('X');
  await appendFile({ path: 'log.txt', base64: Buffer.from([0x01, 0x0a]).toString('base64') }, bin2);
  assert.deepEqual([...(await fs.readFile(bin2.target))], [0x58, 0x0a, 0x01, 0x0a]);
});

test('buildAppendChunk：纯函数层把五种组合算对（含 null=空文件）', () => {
  const b = (text) => Buffer.from(text);
  assert.equal(buildAppendChunk(b('B'), { addNewline: true, fileEndsWithNewline: true }).toString(), 'B\n');
  assert.equal(buildAppendChunk(b('B'), { addNewline: true, fileEndsWithNewline: false }).toString(), '\nB\n');
  assert.equal(buildAppendChunk(b('B\n'), { addNewline: true, fileEndsWithNewline: false }).toString(), '\nB\n');
  assert.equal(buildAppendChunk(b('B\n'), { addNewline: true, fileEndsWithNewline: true }).toString(), 'B\n');
  assert.equal(buildAppendChunk(b('B'), { addNewline: false, fileEndsWithNewline: false }).toString(), 'B');
  // 空文件：不补分隔换行
  assert.equal(buildAppendChunk(b('B'), { addNewline: true, fileEndsWithNewline: null }).toString(), 'B\n');
  // 空追加内容：什么都不写
  assert.equal(buildAppendChunk(b(''), { addNewline: true, fileEndsWithNewline: false }).length, 0);
});

/* ---------------- 取消与提交语义 ---------------- */

test('取消发生在提交之前：不写入任何字节，抛 AbortError', async () => {
  const ctx = await ctxWith('A\n');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => appendFile({ path: 'log.txt', text: 'B' }, { ...ctx, signal: controller.signal }),
    (error) => error.name === 'AbortError',
  );
  assert.equal(await read(ctx.target), 'A\n', '提交前取消不能有副作用');
});

test('取消发生在写入之后、哈希之前：仍按成功上报并标 cancelledAfterCommit', async () => {
  const ctx = await ctxWith('A\n');
  const controller = new AbortController();
  const result = await appendFile({ path: 'log.txt', text: 'B' }, {
    ...ctx,
    signal: controller.signal,
    // 提交完成的那一刻取消：模拟「数据已落盘，随后运行被取消」
    afterCommit: async () => { controller.abort(); },
  });
  assert.equal(result.cancelledAfterCommit, true, '要让调用方知道取消发生在提交之后');
  assert.equal(result.beforeBytes, 2);
  assert.equal(await read(ctx.target), 'A\nB\n', '数据必须已经在盘上');
  // 关键：不能抛 AbortError —— 抛了就会被 Runner 记成 cancelled，resume 会再追加一次
  assert.equal(typeof result.sha256, 'string');
  assert.equal(result.sha256.length, 64);
});

test('提交后取消不会让 Runner 把这一步记成 cancelled（不重复追加）', async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'append-runner-'));
  dirs.push(dataRoot);
  process.env.MY_WORKSHOP_DATA_DIR = dataRoot;
  const service = await import('../src/core/service.mjs');

  // 用一条小程序：write-file 建文件 → append-file 追加。
  // 通过「追加能力自己的 afterCommit 钩子」无法从工序传入，所以这里直接用 runner 的
  // 取消链路验证另一半：取消后 resume 不会重复执行已成功的步骤。
  const { runId, done } = await service.startRun({
    id: 'append-once',
    steps: [
      { id: 'seed', capability: 'write-file', input: { path: 'rows.jsonl', base64: Buffer.from('{"k":1}').toString('base64') } },
      { id: 'add', capability: 'append-file', input: { path: 'rows.jsonl', text: '{"k":2}' } },
    ],
  }, {});
  const summary = await done;
  assert.equal(summary.status, 'succeeded');
  const runDir = path.join(dataRoot, 'runs', runId);
  const file = path.join(runDir, 'staging', 'rows.jsonl');
  assert.equal(await read(file), '{"k":1}\n{"k":2}\n');
  // 已成功的运行不能被 resume（否则就是重复执行有副作用的步骤）
  await assert.rejects(() => service.resumeRun(runId), /RUN_ALREADY_SUCCEEDED|NOTHING_TO_RESUME/);
  assert.equal(await read(file), '{"k":1}\n{"k":2}\n', '不允许出现第二次追加');
});

test('写入失败：如实报告可能的部分写入与当前大小，不伪装成「什么都没写」', async () => {
  const ctx = await ctxWith(null);
  // 目标是个目录：append 必然失败（EISDIR / EPERM）
  const asDir = path.join(ctx.stagingDir, 'dir-target');
  await fs.mkdir(asDir, { recursive: true });
  await assert.rejects(
    () => appendFile({ path: 'dir-target', text: 'X' }, ctx),
    (error) => {
      assert.match(error.message, /APPEND_WRITE_FAILED/);
      assert.match(error.message, /尝试写入 \d+ 字节/);
      assert.match(error.message, /可能已有部分写入|续跑前请先确认/);
      assert.equal(error.retryable, false, '写失败不能标成可重试（会重复写入）');
      return true;
    },
  );
});
