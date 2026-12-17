// 第二阶段新能力的工序集成测试：在真实 runner 里把 list-dir / append-file / diff-text 组合起来跑。
// 这些能力都是标准能力，所以会走 detached worker —— 顺带证明新动作在独立进程里也能用。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as service from '../src/core/service.mjs';

let dataRoot;
let workshopDir;

before(async () => {
  dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'newactions-data-'));
  workshopDir = await fs.mkdtemp(path.join(os.tmpdir(), 'newactions-ws-'));
  process.env.MY_WORKSHOP_DATA_DIR = dataRoot;
  process.env.MY_WORKSHOP_WORKSHOP_DIR = workshopDir;
  // 车间里放几个「历史成果」，让 list-dir 有东西可发现
  await fs.writeFile(path.join(workshopDir, 'old-report.txt'), '旧成果', 'utf8');
  await fs.mkdir(path.join(workshopDir, 'archive'));
  await fs.writeFile(path.join(workshopDir, 'archive', 'copy.txt'), '归档件', 'utf8');
});

after(async () => {
  delete process.env.MY_WORKSHOP_WORKSHOP_DIR;
  await fs.rm(dataRoot, { recursive: true, force: true }).catch(() => {});
  await fs.rm(workshopDir, { recursive: true, force: true }).catch(() => {});
});

async function runSteps(id, steps, input = {}) {
  const { runId, done } = await service.startRun({ id, steps }, input);
  const summary = await done;
  return { runId, summary, runDir: path.join(dataRoot, 'runs', runId) };
}

test('工序：list-dir 发现历史成果 → decode 内容 → 用回执判断要不要重做', async () => {
  const { summary } = await runSteps('newapps-discover', [
    { id: 'scan', capability: 'list-dir', input: { depth: 0 } },
  ]);
  assert.equal(summary.status, 'succeeded', JSON.stringify(summary.crash ?? summary.steps));
  const items = summary.steps[0].output.items;
  assert.ok(items.some((item) => item.path === 'old-report.txt'));
  assert.ok(items.some((item) => item.path === 'archive' && item.type === 'dir'));
  // 默认看不到 .my-workshop（工作区数据目录）
  assert.ok(!items.some((item) => item.path.startsWith('.my-workshop')));
});

test('工序：append-file 累加 JSONL（回执自带前后大小与 sha256），再 diff-text 对比', async () => {
  const { summary } = await runSteps('newapps-append', [
    { id: 'seed', capability: 'write-file', input: { path: 'rows.jsonl', base64: Buffer.from('{"k":1}').toString('base64') } },
    { id: 'more', capability: 'append-file', input: { path: 'rows.jsonl', text: '{"k":2}' } },
    { id: 'again', capability: 'append-file', input: { path: 'rows.jsonl', text: '{"k":3}' } },
    { id: 'diff', capability: 'diff-text', input: { oldText: '{"k":1}\n', newText: '{"k":1}\n{"k":2}\n{"k":3}\n' } },
  ]);
  assert.equal(summary.status, 'succeeded', JSON.stringify(summary.crash ?? summary.steps.map((step) => step.error)));
  const seeded = summary.steps[0].output;
  const first = summary.steps[1].output;
  const second = summary.steps[2].output;
  // 前后大小能对上：7（无换行）→ 补 1 个换行 + 7 字节 + 1 个换行 = 16 → +8 = 24
  assert.equal(seeded.bytes, 7);
  assert.equal(first.beforeBytes, 7);
  assert.equal(first.afterBytes, 16);
  assert.equal(second.beforeBytes, 16);
  assert.equal(second.afterBytes, 24);
  assert.notEqual(first.sha256, second.sha256);
  const diff = summary.steps[3].output;
  assert.equal(diff.changed, true);
  assert.equal(diff.addedLines, 2);
});

test('工序：replace-text auto 换行在真实工序里能命中 CRLF 原文', async () => {
  const crlf = Buffer.from('标题\r\n正文第一句\r\n结束', 'utf8');
  // 暂存区在数据根下，read-file 默认读不到（这是刻意的：暂存区内容用步骤输出直接往下传）。
  // 这里走 decode-text：直接给 base64。
  const { summary } = await runSteps('newapps-newline', [
    { id: 'seed', capability: 'write-file', input: { path: 'doc.txt', base64: crlf.toString('base64') } },
    { id: 'decode', capability: 'decode-text', input: { base64: crlf.toString('base64') } },
    {
      id: 'fix',
      capability: 'replace-text',
      input: { text: '$steps.decode.output.text', from: '正文第一句\n结束', to: '正文第二句\r\n结束', matchNewlines: 'auto' },
    },
  ]);
  assert.equal(summary.status, 'succeeded', JSON.stringify(summary.crash ?? summary.steps.map((step) => step.error)));
  const fixed = summary.steps[2].output;
  assert.equal(fixed.count, 1);
  assert.equal(fixed.newlineStyle, 'crlf');
  assert.equal(fixed.text, '标题\r\n正文第二句\r\n结束');
});

test('工序：list-dir 发现文档 → extract-document 抽取 → 用提取的文本做后续', async () => {
  // 车间里放一份 xlsx（用最小 zip 写入器造），工序先发现再抽取
  const zlib = await import('node:zlib');
  const crc = (buf) => {
    let table = crc.table;
    if (!table) {
      table = new Int32Array(256);
      for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c; }
      crc.table = table;
    }
    let value = -1;
    for (let i = 0; i < buf.length; i += 1) value = (value >>> 8) ^ table[(value ^ buf[i]) & 0xff];
    return (value ^ -1) >>> 0;
  };
  const zip = (files) => {
    const chunks = []; const central = []; let offset = 0;
    for (const [name, content] of Object.entries(files)) {
      const data = Buffer.from(content, 'utf8');
      const comp = zlib.deflateRawSync(data);
      const nameBuf = Buffer.from(name, 'utf8');
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
      local.writeUInt16LE(8, 8); local.writeUInt32LE(crc(data), 14);
      local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
      chunks.push(local, nameBuf, comp);
      const cen = Buffer.alloc(46);
      cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
      cen.writeUInt16LE(8, 10); cen.writeUInt32LE(crc(data), 16); cen.writeUInt32LE(comp.length, 20);
      cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
      central.push(Buffer.concat([cen, nameBuf]));
      offset += local.length + nameBuf.length + comp.length;
    }
    const cenBuf = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(central.length, 8); eocd.writeUInt16LE(central.length, 10);
    eocd.writeUInt32LE(cenBuf.length, 12); eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...chunks, cenBuf, eocd]);
  };
  const xlsx = zip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types/>',
    'xl/workbook.xml': '<?xml version="1.0"?><workbook><sheets><sheet name="成绩" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<?xml version="1.0"?><sst><si><t>学号</t></si><si><t>分数</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2"><v>1</v></c><c r="B2"><v>88</v></c></row></sheetData></worksheet>',
  });
  await fs.writeFile(path.join(workshopDir, 'scores.xlsx'), xlsx);

  const { summary } = await runSteps('newapps-doc', [
    { id: 'scan', capability: 'list-dir', input: { match: '*.xlsx' } },
    { id: 'read', capability: 'extract-document', input: { path: '$steps.scan.output.items[0].path' } },
    { id: 'check', capability: 'verify-data', input: { text: '$steps.read.output.text', expect: { containsAll: ['成绩', '学号', '88'] } } },
  ]);
  assert.equal(summary.status, 'succeeded', JSON.stringify(summary.crash ?? summary.steps.map((step) => step.error)));
  const extracted = summary.steps[1].output;
  assert.equal(extracted.format, 'xlsx');
  assert.deepEqual(extracted.sheets[0].columns, ['学号', '分数']);
  assert.equal(summary.steps[2].output.ok, true, JSON.stringify(summary.steps[2].output));
  await fs.rm(path.join(workshopDir, 'scores.xlsx'), { force: true });
});

test('工序：秘密目录在真实工序里被入口拒绝', async () => {
  const prev = process.env.AGENT_TOOLKIT_SECRET_DIRS;
  process.env.AGENT_TOOLKIT_SECRET_DIRS = path.resolve(os.tmpdir());
  try {
    const { summary } = await runSteps('newapps-secret', [
      { id: 'bad', capability: 'list-dir', input: { dir: path.resolve(os.tmpdir()) } },
    ]);
    assert.equal(summary.status, 'failed');
    assert.match(summary.steps[0].error, /SECRET_PATH_DENIED/);
  } finally {
    if (prev === undefined) delete process.env.AGENT_TOOLKIT_SECRET_DIRS;
    else process.env.AGENT_TOOLKIT_SECRET_DIRS = prev;
  }
});
