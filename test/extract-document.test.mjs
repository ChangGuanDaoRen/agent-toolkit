// 文档抽取（extract-document）的测试：DOCX / XLSX / PDF 三种格式，
// 覆盖正常、空、非法、超大、越界、扫描件、合并单元格、多工作表。
//
// 测试夹具在代码里现场生成（最小 zip 写入器 + 最小 PDF 写入器），
// 不依赖外部文件、也不引第三方库——CI 上任何一个平台都能造出同一份输入。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { run as extractDocument } from '../src/capabilities/extract-document.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function workshop() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docx-'));
  dirs.push(root);
  return root;
}

/* ---------- 最小 zip 写入器（deflate） ---------- */

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
    crc32.table = table;
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i += 1) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function makeZip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const compressed = zlib.deflateRawSync(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 名字
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, compressed);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(compressed.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cen, nameBuf]));
    offset += local.length + nameBuf.length + compressed.length;
  }
  const cenStart = offset;
  const cenBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(cenBuf.length, 12);
  eocd.writeUInt32LE(cenStart, 16);
  return Buffer.concat([...chunks, cenBuf, eocd]);
}

function docxBytes(bodyXml) {
  return makeZip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types/>',
    'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>${bodyXml}</w:body></w:document>`,
  });
}

function xlsxBytes({ sheets, shared = [] }) {
  const sheetXmls = sheets.map((sheet) => [
    `xl/worksheets/${sheet.file}`,
    `<?xml version="1.0"?><worksheet><sheetData>${sheet.rows}</sheetData>${sheet.merges ? `<mergeCells>${sheet.merges}</mergeCells>` : ''}</worksheet>`,
  ]);
  return makeZip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types/>',
    'xl/workbook.xml': `<?xml version="1.0"?><workbook><sheets>${sheets
      .map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
      .join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships>${sheets
      .map((sheet, index) => `<Relationship Id="rId${index + 1}" Target="worksheets/${sheet.file}"/>`)
      .join('')}</Relationships>`,
    'xl/sharedStrings.xml': `<?xml version="1.0"?><sst>${shared.map((text) => `<si><t>${text}</t></si>`).join('')}</sst>`,
    ...Object.fromEntries(sheetXmls),
  });
}

function pdfBytes({ pages, imageOnly = false }) {
  const out = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets = {};
  let length = out[0].length;
  const add = (num, data) => {
    offsets[num] = length;
    const buf = Buffer.concat([Buffer.from(`${num} 0 obj\n`, 'latin1'), data, Buffer.from('\nendobj\n', 'latin1')]);
    out.push(buf);
    length += buf.length;
  };
  add(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'));
  const pageNums = pages.map((_, index) => 4 + index * 2);
  add(2, Buffer.from(`<< /Type /Pages /Kids [${pageNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>`, 'latin1'));
  add(3, Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', 'latin1'));
  pages.forEach((text, index) => {
    const pageNum = 4 + index * 2;
    const contentNum = pageNum + 1;
    if (imageOnly) {
      add(contentNum, Buffer.from('<< /Length 4 /Filter /DCTDecode >>\nstream\n\xff\xd8\xff\xd9\nendstream', 'latin1'));
      add(pageNum, Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentNum} 0 R >>`, 'latin1'));
      return;
    }
    const content = zlib.deflateSync(Buffer.from(`BT /F1 12 Tf 72 720 Td (${text}) Tj ET`, 'latin1'));
    add(contentNum, Buffer.concat([
      Buffer.from(`<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      content,
      Buffer.from('\nendstream', 'latin1'),
    ]));
    add(pageNum, Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentNum} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`, 'latin1'));
  });
  const xref = length;
  const total = 4 + pages.length * 2;
  const trailer = [`xref\n0 ${total}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i < total; i += 1) trailer.push(`${String(offsets[i] ?? 0).padStart(10, '0')} 00000 n \n`);
  trailer.push(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  out.push(Buffer.from(trailer.join(''), 'latin1'));
  return Buffer.concat(out);
}

/* ---------- DOCX ---------- */

test('DOCX：标题层级、正文段落、表格都抽出来，文本按阅读顺序', async () => {
  const root = await workshop();
  const bytes = docxBytes(
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章</w:t></w:r></w:p>'
    + '<w:p><w:r><w:t>正文一段。</w:t></w:r></w:p>'
    + '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>指标</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>数值</w:t></w:r></w:p></w:tc></w:tr>'
    + '<w:tr><w:tc><w:p><w:r><w:t>温度</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>25</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
  );
  await fs.writeFile(path.join(root, 'a.docx'), bytes);
  const out = await extractDocument({ path: 'a.docx' }, { workshopDir: root });
  assert.equal(out.format, 'docx');
  assert.equal(out.extractorVersion, '1.0.0');
  assert.equal(typeof out.sourceSha256, 'string');
  assert.deepEqual(out.paragraphs.map((item) => item.text), ['第一章', '正文一段。']);
  assert.equal(out.paragraphs[0].heading, 1);
  assert.equal(out.tables.length, 1);
  assert.deepEqual(out.tables[0].rows, [['指标', '数值'], ['温度', '25']]);
  assert.match(out.text, /^# 第一章/m);
  assert.match(out.text, /\| 温度 \| 25 \|/);
});

test('DOCX：图片与公式不能抽，要给明确 warning', async () => {
  const root = await workshop();
  const bytes = docxBytes(
    '<w:p><w:r><w:t>看图</w:t></w:r><w:r><w:drawing/></w:r></w:p>'
    + '<w:p><m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath></w:p>',
  );
  await fs.writeFile(path.join(root, 'img.docx'), bytes);
  const out = await extractDocument({ path: 'img.docx' }, { workshopDir: root });
  assert.ok(out.warnings.includes('DOCX_HAS_IMAGE'));
  assert.ok(out.warnings.includes('DOCX_HAS_EQUATIONS'));
});

test('DOCX：空文档 → 空文本、无表格，不报成功以外的假数据', async () => {
  const root = await workshop();
  await fs.writeFile(path.join(root, 'empty.docx'), docxBytes(''));
  const out = await extractDocument({ path: 'empty.docx' }, { workshopDir: root });
  assert.equal(out.text, '');
  assert.deepEqual(out.paragraphs, []);
  assert.deepEqual(out.tables, []);
});

/* ---------- XLSX ---------- */

test('XLSX：多工作表分开，各自有表头与行数据（不混成一段）', async () => {
  const root = await workshop();
  const bytes = xlsxBytes({
    shared: ['姓名', '分数', '张三'],
    sheets: [
      {
        name: '数据',
        file: 'sheet1.xml',
        rows: '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
          + '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>95</v></c></row>',
      },
      {
        name: '汇总',
        file: 'sheet2.xml',
        rows: '<row r="1"><c r="A1" t="inlineStr"><is><t>合计</t></is></c></row>',
      },
    ],
  });
  await fs.writeFile(path.join(root, 'a.xlsx'), bytes);
  const out = await extractDocument({ path: 'a.xlsx' }, { workshopDir: root });
  assert.equal(out.format, 'xlsx');
  assert.deepEqual(out.sheets.map((sheet) => sheet.name), ['数据', '汇总']);
  assert.deepEqual(out.sheets[0].columns, ['姓名', '分数']);
  assert.deepEqual(out.sheets[0].rows[1].cells, ['张三', '95']);
  assert.deepEqual(out.sheets[1].rows[0].cells, ['合计']);
  // 文本里两张表各成一节
  assert.match(out.text, /## 工作表：数据/);
  assert.match(out.text, /## 工作表：汇总/);
});

test('XLSX：合并单元格与空单元格都要有交代', async () => {
  const root = await workshop();
  const bytes = xlsxBytes({
    shared: ['合并列'],
    sheets: [{
      name: '表1',
      file: 'sheet1.xml',
      rows: '<row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="B2"><v>7</v></c></row>',
      merges: '<mergeCell ref="A1:B1"/>',
    }],
  });
  await fs.writeFile(path.join(root, 'm.xlsx'), bytes);
  const out = await extractDocument({ path: 'm.xlsx' }, { workshopDir: root });
  assert.deepEqual(out.sheets[0].merges, ['A1:B1']);
  assert.ok(out.warnings.some((warning) => warning.startsWith('XLSX_HAS_MERGED_CELLS')));
  // 第二行只有 B 列：A 列补空串，不能把 7 挪到第一列
  assert.deepEqual(out.sheets[0].rows[1].cells, ['', '7']);
});

/* ---------- PDF ---------- */

test('PDF：按页抽文本，页码保留', async () => {
  const root = await workshop();
  await fs.writeFile(path.join(root, 'a.pdf'), pdfBytes({ pages: ['Hello one', 'Second page'] }));
  const out = await extractDocument({ path: 'a.pdf' }, { workshopDir: root });
  assert.equal(out.format, 'pdf');
  assert.equal(out.pageCount, 2);
  assert.deepEqual(out.pages.map((page) => page.text), ['Hello one', 'Second page']);
  assert.match(out.text, /--- 第 1 页 ---/);
  assert.match(out.text, /--- 第 2 页 ---/);
  assert.equal(out.scanned, undefined);
});

test('PDF：扫描件（只有图）必须报 scanned，不能伪装成功', async () => {
  const root = await workshop();
  await fs.writeFile(path.join(root, 'scan.pdf'), pdfBytes({ pages: ['x'], imageOnly: true }));
  const out = await extractDocument({ path: 'scan.pdf' }, { workshopDir: root });
  assert.equal(out.scanned, true);
  assert.equal(out.extractable, false);
  assert.deepEqual(out.pages, []);
  assert.ok(out.warnings.includes('PDF_NO_EXTRACTABLE_TEXT'));
  assert.ok(out.warnings.includes('PDF_IMAGES_ONLY_LIKELY_SCANNED'));
});

/* ---------- 错误与边界 ---------- */

test('不支持的后缀：明确报 UNSUPPORTED，不猜', async () => {
  const root = await workshop();
  await fs.writeFile(path.join(root, 'a.txt'), 'hello', 'utf8');
  await assert.rejects(extractDocument({ path: 'a.txt' }, { workshopDir: root }), /EXTRACT_DOCUMENT_UNSUPPORTED/);
});

test('全盘文档可读（排除秘密目录）；不存在的文件报结构化错误', async () => {
  const root = await workshop();
  const outside = await workshop();
  await fs.writeFile(path.join(outside, 'a.docx'), docxBytes('<w:p><w:r><w:t>外部文档正文</w:t></w:r></w:p>'), 'utf8');
  // 工作区外文档现在可按绝对路径读取（共同全盘读取权）
  const outsideResult = await extractDocument({ path: path.join(outside, 'a.docx') }, { workshopDir: root });
  assert.match(outsideResult.text, /外部文档正文/);
  // 秘密目录在入口拒绝
  const prev = process.env.AGENT_TOOLKIT_SECRET_DIRS;
  process.env.AGENT_TOOLKIT_SECRET_DIRS = outside;
  try {
    await assert.rejects(extractDocument({ path: path.join(outside, 'a.docx') }, { workshopDir: root }), /SECRET_PATH_DENIED/);
  } finally {
    if (prev === undefined) delete process.env.AGENT_TOOLKIT_SECRET_DIRS;
    else process.env.AGENT_TOOLKIT_SECRET_DIRS = prev;
  }
  await assert.rejects(extractDocument({ path: '../x.docx' }, { workshopDir: root }), /EXTRACT_DOCUMENT_READ_FAILED/);
  await assert.rejects(extractDocument({ path: 'nope.docx' }, { workshopDir: root }), /EXTRACT_DOCUMENT_READ_FAILED/);
  await assert.rejects(extractDocument({}, { workshopDir: root }), /EXTRACT_DOCUMENT_NO_PATH/);
});

test('超大文件在读取前就被上限挡住', async () => {
  const root = await workshop();
  // 41MB：只造头部是 PDF，内容无关（上限判断在解析之前）
  const head = Buffer.from('%PDF-1.4\n', 'latin1');
  const big = Buffer.alloc(41 * 1024 * 1024, 0x20);
  head.copy(big);
  await fs.writeFile(path.join(root, 'big.pdf'), big);
  await assert.rejects(extractDocument({ path: 'big.pdf' }, { workshopDir: root }), /EXTRACT_DOCUMENT_TOO_LARGE/);
});

test('损坏的 zip：报结构化错误，不吞异常', async () => {
  const root = await workshop();
  await fs.writeFile(path.join(root, 'broken.docx'), Buffer.from('PK\x03\x04garbage', 'latin1'));
  await assert.rejects(extractDocument({ path: 'broken.docx' }, { workshopDir: root }), /EXTRACT_DOCUMENT_CORRUPT_ZIP|DOCX_NO_DOCUMENT_PART/);
});
