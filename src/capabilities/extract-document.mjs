// 文档抽取：把 PDF / DOCX / XLSX 变成结构化文本，供工作流直接消费。
// 为什么是内置动作而不是能力：它不调模型，纯机械；做成能力等于让模型去「读」，白花钱。
//
// 支持的格式分阶段实现，未支持的一律明确报错，不假装成功：
//   DOCX：标题、段落、表格（word/document.xml 里的段落样式与表格结构）
//   XLSX：工作表、表头、单元格、合并单元格（不能把多表混成一段）
//   PDF ：文本流可抽取的部分按页给；扫描件（只有图）必须报 scanned/unrecoverable，
//         不能把「零页」当成「抽取成功」。
//
// 输出统一形状：sourcePath / sourceSha256 / format / extractorVersion / text / warnings / ...
// 还有硬上限：文件大小、页数、表数、总输出量——大文档不能把调用方上下文撑满。
import { getEnv } from '../core/env.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { isInside, realResolve } from '../core/paths.mjs';
import { readZipEntry, listZipEntries } from '../core/zip.mjs';
import { scanXml, decodeEntities } from '../core/xml.mjs';

export const EXTRACTOR_VERSION = '1.0.0';

// 硬上限：文件大小与输出版本量都要有明文，别让一份 200MB 的 xlsx 把 worker 拖死
const LIMITS = {
  maxBytes: 40 * 1024 * 1024,
  maxPages: 400,
  maxSheets: 40,
  maxRowsPerSheet: 20000,
  maxCellsPerSheet: 200000,
  maxOutputChars: 400000,
};

function readRootsOf(ctx) {
  const workshop = typeof ctx?.workshopDir === 'string' && ctx.workshopDir !== '' ? ctx.workshopDir : null;
  const extra = Array.isArray(ctx?.readRoots)
    ? ctx.readRoots
    : String(getEnv('READ_ROOTS') ?? '').split(/[;,]/).map((item) => item.trim()).filter(Boolean);
  const roots = [];
  for (const item of [workshop, ...extra]) {
    if (!item) continue;
    try { roots.push({ root: item, real: fs.realpathSync?.native ? fs.realpathSync.native(item) : item }); } catch { /* 不存在就不算读根 */ }
  }
  return roots;
}

function detectFormat(bytes, filename) {
  const ext = path.extname(String(filename ?? '')).toLowerCase();
  // PDF 头允许前面有垃圾字节（有些生成器会塞 BOM）
  const head = bytes.slice(0, 1024).toString('latin1');
  if (head.includes('%PDF-')) return 'pdf';
  const isZip = bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (isZip) {
    // 有 zip 魔数但读不出中央目录：这是「文件坏了」，不是「格式不支持」。
    // 把两种情形混成一句 UNSUPPORTED，排错时会往错的方向走。
    let names;
    try {
      names = listZipEntries(bytes);
    } catch (cause) {
      const err = new Error(`EXTRACT_DOCUMENT_CORRUPT_ZIP:${cause?.message ?? 'bad zip'}（文件像 zip 但读不出目录，可能已损坏或不完整）`);
      err.retryable = false;
      throw err;
    }
    if (names.includes('word/document.xml')) return 'docx';
    if (names.includes('xl/workbook.xml')) return 'xlsx';
    const err = new Error(`EXTRACT_DOCUMENT_UNSUPPORTED_OOXML:（zip 里没有 word/document.xml 或 xl/workbook.xml，不是 docx/xlsx）`);
    err.retryable = false;
    throw err;
  }
  if (ext === '.pdf') return 'pdf';
  return null;
}

/* ---------------- DOCX ---------------- */

function docxExtract(bytes, warnings) {
  const doc = readZipEntry(bytes, 'word/document.xml');
  if (!doc) throw new Error('DOCX_NO_DOCUMENT_PART');
  const xml = doc.toString('utf8');
  const paragraphs = [];
  const tables = [];

  // 一遍扫描：跟踪段落与表格结构
  let inParagraph = false;
  let paragraphStyle = '';
  let paragraphText = '';
  let inTable = false;
  let tableRows = [];
  let rowCells = [];
  let cellText = '';
  let inCell = false;
  let headingLevel = 0;

  const paraStyleToHeading = (styleId) => {
    const match = /^Heading(\d)$/i.exec(styleId ?? '');
    if (match) return Number(match[1]);
    if (/^Title$/i.test(styleId ?? '')) return 1;
    return 0;
  };

  for (const event of scanXml(xml)) {
    if (event.type === 'open') {
      if (event.name === 'w:tbl') { inTable = true; tableRows = []; continue; }
      if (event.name === 'w:tr' && inTable) { rowCells = []; continue; }
      if (event.name === 'w:tc' && inTable) { inCell = true; cellText = ''; continue; }
      if (event.name === 'w:p') { inParagraph = true; paragraphText = ''; paragraphStyle = ''; continue; }
      if (event.name === 'w:pStyle') { paragraphStyle = event.attrs['w:val'] ?? ''; continue; }
      // 单元格与段落嵌套时，w:p 也在 cell 里：照样收集文本
      if (event.name === 'w:tab') { paragraphText += '\t'; cellText += '\t'; continue; }
      if (event.name === 'w:br') { paragraphText += '\n'; cellText += '\n'; continue; }
      // 图片只有一个占位引用：抽不出内容，但要如实记
      if (event.name === 'w:drawing' || event.name === 'w:pict') { warnings.push('DOCX_HAS_IMAGE'); }
      continue;
    }
    if (event.type === 'self') {
      if (event.name === 'w:pStyle') { paragraphStyle = event.attrs['w:val'] ?? ''; }
      if (event.name === 'w:br') { paragraphText += '\n'; cellText += '\n'; }
      if (event.name === 'w:tab') { paragraphText += '\t'; cellText += '\t'; }
      if (event.name === 'w:drawing' || event.name === 'w:pict') warnings.push('DOCX_HAS_IMAGE');
      continue;
    }
    if (event.type === 'text') {
      if (inParagraph) paragraphText += event.text;
      if (inCell) cellText += event.text;
      continue;
    }
    // close
    if (event.name === 'w:tc' && inTable) {
      rowCells.push(cellText.trim());
      inCell = false;
      cellText = '';
      continue;
    }
    if (event.name === 'w:tr' && inTable) {
      if (rowCells.length > 0) tableRows.push(rowCells);
      rowCells = [];
      continue;
    }
    if (event.name === 'w:tbl' && inTable) {
      if (tableRows.length > 0) tables.push({ rows: tableRows });
      inTable = false;
      tableRows = [];
      continue;
    }
    if (event.name === 'w:p') {
      const textValue = paragraphText.trim();
      // 单元格里的段落不算正文段落（已经进 cellText）
      if (!inTable) {
        headingLevel = paraStyleToHeading(paragraphStyle);
        if (textValue !== '' || headingLevel > 0) {
          paragraphs.push({ text: textValue, ...(headingLevel > 0 ? { heading: headingLevel } : {}) });
        }
      }
      inParagraph = false;
      paragraphText = '';
      continue;
    }
  }

  // 数学公式：OOXML 里是 m:oMath，抽不出可读文本
  if (/<m:oMath[\s>]/.test(xml)) warnings.push('DOCX_HAS_EQUATIONS');

  // 行内展示用文本：标题用 #，表格用 markdown 风格（一眼能看出是表）
  const lines = [];
  for (const para of paragraphs) {
    if (para.heading) lines.push(`${'#'.repeat(para.heading)} ${para.text}`);
    else lines.push(para.text);
  }
  for (const [index, table] of tables.entries()) {
    lines.push('');
    lines.push(`[表 ${index + 1}]`);
    for (const row of table.rows) lines.push(`| ${row.join(' | ')} |`);
  }

  return {
    text: lines.join('\n'),
    paragraphs,
    tables,
  };
}

/* ---------------- XLSX ---------------- */

function xlsxExtract(bytes, warnings) {
  const sharedBuf = readZipEntry(bytes, 'xl/sharedStrings.xml');
  const sheetNameMap = new Map(); // r:id -> 名字
  const workbook = readZipEntry(bytes, 'xl/workbook.xml');
  if (!workbook) throw new Error('XLSX_NO_WORKBOOK');
  const rels = readZipEntry(bytes, 'xl/_rels/workbook.xml.rels');
  const relTarget = new Map();
  if (rels) {
    for (const event of scanXml(rels.toString('utf8'))) {
      if ((event.type === 'open' || event.type === 'self') && event.name === 'Relationship') {
        relTarget.set(event.attrs.Id, event.attrs.Target);
      }
    }
  }
  const sheetOrder = [];
  for (const event of scanXml(workbook.toString('utf8'))) {
    // <sheet .../> 多数生成器写成自闭合，两种都要认
    if ((event.type === 'open' || event.type === 'self') && event.name === 'sheet') {
      const name = event.attrs.name ?? '';
      const rid = event.attrs['r:id'] ?? '';
      sheetNameMap.set(rid, name);
      sheetOrder.push({ name, rid });
    }
  }

  // 共享字符串：<si><t>文本</t></si>，富文本会拆成多个 r/t，拼起来
  const shared = [];
  if (sharedBuf) {
    let current = null;
    for (const event of scanXml(sharedBuf.toString('utf8'))) {
      if (event.type === 'open' && event.name === 'si') { current = []; continue; }
      if (event.type === 'text' && current) { current.push(event.text); continue; }
      if (event.type === 'close' && event.name === 'si') { shared.push(current.join('')); current = null; }
    }
  }

  const sheets = [];
  let totalCells = 0;
  for (const [index, sheet] of sheetOrder.entries()) {
    if (index >= LIMITS.maxSheets) { warnings.push(`XLSX_SHEETS_TRUNCATED:${sheetOrder.length}`); break; }
    const target = relTarget.get(sheet.rid) ?? `worksheets/sheet${index + 1}.xml`;
    const entryName = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
    const buf = readZipEntry(bytes, entryName);
    if (!buf) { warnings.push(`XLSX_SHEET_MISSING:${sheet.name}`); continue; }
    const xml = buf.toString('utf8');

    const rows = [];
    const merges = [];
    let currentRow = null;
    let currentCell = null;
    let cellType = '';
    let cellValue = '';
    let inlineText = '';
    let inInlineString = false;
    let headerRowIndex = null;
    for (const event of scanXml(xml)) {
      if (event.type === 'open' || event.type === 'self') {
        if (event.name === 'row') {
          if (currentRow) rows.push(currentRow);
          const r = Number(event.attrs.r);
          currentRow = { rowIndex: Number.isFinite(r) ? r : rows.length + 1, cells: [] };
          continue;
        }
        if (event.name === 'c') {
          const ref = event.attrs.r ?? '';
          cellType = event.attrs.t ?? '';
          cellValue = '';
          inlineText = '';
          currentCell = { ref, ...(cellType === 's' ? { shared: true } : {}) };
          if (event.type === 'self') {
            // 空单元格：只有样式没有值
            currentRow?.cells.push({ ref, value: '' });
            currentCell = null;
          }
          continue;
        }
        if (event.name === 'v' && currentCell) { cellValue = ''; continue; }
        if (event.name === 'is') { inInlineString = true; continue; }
        if (event.name === 'rPh') { warnings.push('XLSX_HAS_PHONETIC'); }
        if (event.name === 'mergeCell' && event.attrs.ref) merges.push(event.attrs.ref);
        if (event.name === 'sheetData') { /* 进入表体 */ }
        continue;
      }
      if (event.type === 'text') {
        if (currentCell && inInlineString) inlineText += event.text;
        else if (currentCell) cellValue += event.text;
        continue;
      }
      if (event.name === 'is') { inInlineString = false; continue; }
      if (event.name === 'c' && currentCell) {
        let value = inlineText !== '' ? inlineText : cellValue;
        if (cellType === 's' && value !== '') {
          const sharedIndex = Number(value);
          value = Number.isInteger(sharedIndex) ? (shared[sharedIndex] ?? '') : value;
        }
        if (cellType === 'inlineStr') value = inlineText;
        currentCell.value = value;
        currentRow?.cells.push(currentCell);
        currentCell = null;
        continue;
      }
      if (event.name === 'row' && currentRow) {
        rows.push(currentRow);
        currentRow = null;
        continue;
      }
    }
    if (currentRow) rows.push(currentRow);

    // 表头识别：第一行全是字符串且下一行存在时当作表头
    const first = rows[0];
    if (first && first.cells.length > 0 && first.cells.every((cell) => typeof cell.value === 'string' && cell.value !== '')) {
      headerRowIndex = first.rowIndex;
    }
    const columns = headerRowIndex !== null
      ? first.cells.map((cell) => cell.value)
      : [];

    // 行内数据：按列号展开，缺的补空
    const matrix = [];
    let truncatedRows = false;
    for (const row of rows) {
      if (matrix.length >= LIMITS.maxRowsPerSheet) { truncatedRows = true; break; }
      const byColumn = new Map();
      for (const cell of row.cells) {
        const col = /^[A-Z]+/.exec(String(cell.ref ?? ''))?.[0] ?? '';
        const columnIndex = colToIndex(col);
        if (columnIndex >= 0) byColumn.set(columnIndex, cell.value);
      }
      const width = byColumn.size > 0 ? Math.max(...byColumn.keys()) + 1 : 0;
      const line = Array.from({ length: width }, (_, i) => byColumn.get(i) ?? '');
      matrix.push({ rowIndex: row.rowIndex, cells: line });
      totalCells += line.length;
      if (totalCells >= LIMITS.maxCellsPerSheet) { truncatedRows = true; break; }
    }
    if (truncatedRows) warnings.push(`XLSX_ROWS_TRUNCATED:${sheet.name}`);
    if (currentCell) { /* 有未闭合的单元格：不影响已读到的值 */ }
    if (merges.length > 0) warnings.push(`XLSX_HAS_MERGED_CELLS:${sheet.name}:${merges.length}`);

    sheets.push({
      name: sheet.name,
      ...(headerRowIndex !== null ? { headerRowIndex, columns } : {}),
      rows: matrix,
      merges,
      truncated: truncatedRows,
    });
  }

  // 展示文本：每张表单独一节，不混成一段
  const lines = [];
  for (const sheet of sheets) {
    lines.push(`## 工作表：${sheet.name}`);
    if (sheet.columns?.length > 0) lines.push(`表头：${sheet.columns.join(' | ')}`);
    for (const row of sheet.rows) lines.push(row.cells.join('\t'));
    lines.push('');
  }
  return { text: lines.join('\n').trimEnd(), sheets };
}

function colToIndex(col) {
  if (!col) return -1;
  let index = 0;
  for (const ch of col) index = index * 26 + (ch.charCodeAt(0) - 64);
  return index - 1;
}

/* ---------------- PDF ---------------- */

/** 解出内容流里的文本操作符（Tj / TJ / ' / "），返回该流的纯文本。 */
function pdfStreamToText(content, warnings) {
  const out = [];
  // 只取 show-text 操作的字符串：(...) Tj  与  [(...) 数值 (...)] TJ
  const regex = /\((?:\\.|[^\\()])*\)\s*Tj|\[(?:[^\][\\]|\\.)*\]\s*TJ|\b(BT|ET|T\*|Td|TD|Tm)\b|'(?:[^']*)'|"(?:[^"])*"/g;
  const decodeLiteral = (literal) => {
    // 去掉外层括号
    const body = literal.slice(1, -1);
    return decodePdfString(body);
  };
  let match;
  while ((match = regex.exec(content)) !== null) {
    const token = match[0];
    if (token === 'BT') { out.push('\n'); continue; }
    if (token === 'T*' || token.startsWith('Td') || token.startsWith('TD') || token.startsWith('Tm')) {
      out.push('\n');
      continue;
    }
    if (token.endsWith('Tj')) {
      const literal = token.slice(0, token.lastIndexOf('Tj')).trim();
      if (literal.startsWith('(')) out.push(decodeLiteral(literal));
      continue;
    }
    if (token.endsWith('TJ')) {
      const arrayBody = token.slice(0, token.lastIndexOf('TJ')).trim();
      const items = arrayBody.match(/\((?:\\.|[^\\()])*\)/g) ?? [];
      for (const item of items) out.push(decodeLiteral(item));
      // 数组里的负数通常是字距调整，正数微调不必强插空格
      continue;
    }
  }
  if (out.length === 0) warnings.push('PDF_PAGE_NO_TEXT');
  return out.join('');
}

function decodePdfString(body) {
  let result = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== '\\') { result += ch; continue; }
    const next = body[i + 1];
    if (next === undefined) break;
    if (next === 'n') { result += '\n'; i += 1; continue; }
    if (next === 'r') { result += '\r'; i += 1; continue; }
    if (next === 't') { result += '\t'; i += 1; continue; }
    if (next === 'b') { result += '\b'; i += 1; continue; }
    if (next === 'f') { result += '\f'; i += 1; continue; }
    if (next === '(' || next === ')' || next === '\\') { result += next; i += 1; continue; }
    if (/[0-7]/.test(next)) {
      let octal = '';
      let j = i + 1;
      while (j < body.length && octal.length < 3 && /[0-7]/.test(body[j])) { octal += body[j]; j += 1; }
      result += String.fromCharCode(Number.parseInt(octal, 8));
      i = j - 1;
      continue;
    }
    result += next;
    i += 1;
  }
  return result;
}

function pdfExtract(bytes, warnings) {
  const latin = bytes.toString('latin1');
  // 页对象数量：/Type /Page（不是 /Pages）就是页
  const pageMatches = latin.match(/\/Type\s*\/Page[^s]/g) ?? [];
  const pageCount = pageMatches.length;

  // 逐个流尝试解压：FlateDecode 的流解压后按上面那套操作符取文本
  const pages = [];
  let cursor = 0;
  let streamCount = 0;
  while (pages.length < LIMITS.maxPages) {
    const streamAt = latin.indexOf('stream', cursor);
    if (streamAt < 0) break;
    const endAt = latin.indexOf('endstream', streamAt);
    if (endAt < 0) break;
    // 流数据从 stream 后的第一个换行开始
    let dataStart = streamAt + 'stream'.length;
    if (latin[dataStart] === '\r') dataStart += 1;
    if (latin[dataStart] === '\n') dataStart += 1;
    const raw = bytes.subarray(dataStart, endAt);
    const beforeStream = latin.slice(Math.max(0, streamAt - 400), streamAt);
    cursor = endAt + 'endstream'.length;
    streamCount += 1;
    if (streamCount > 20000) { warnings.push('PDF_STREAM_LIMIT'); break; }

    let inflated = null;
    if (/\/FlateDecode/.test(beforeStream)) {
      try { inflated = zlib.inflateSync(raw); } catch { try { inflated = zlib.inflateRawSync(raw); } catch { inflated = null; } }
    }
    if (!inflated || inflated.length === 0) continue;
    const content = inflated.toString('latin1');
    // 只处理带文本操作符的流
    if (!/\bTj\b|\bTJ\b/.test(content)) continue;
    const text = pdfStreamToText(content, warnings);
    if (text.replace(/\s/g, '') === '') continue;
    pages.push({ page: pages.length + 1, text: text.replace(/\n{3,}/g, '\n\n').trim() });
  }

  // 没有可抽取文本：可能是扫描件（只有图片），必须如实说，不能说「成功但空」
  const scanned = pages.length === 0;
  if (scanned) {
    warnings.push('PDF_NO_EXTRACTABLE_TEXT');
    if (/\/(DCTDecode|JPXDecode|CCITTFaxDecode|JBIG2Decode)/.test(latin)) warnings.push('PDF_IMAGES_ONLY_LIKELY_SCANNED');
  }
  if (pageCount > LIMITS.maxPages) warnings.push(`PDF_PAGES_TRUNCATED:${pageCount}`);

  const text = pages.map((page) => `--- 第 ${page.page} 页 ---\n${page.text}`).join('\n\n');
  return {
    text,
    pages,
    pageCount: pageCount || pages.length,
    ...(scanned ? { scanned: true } : {}),
  };
}

/* ---------------- 入口 ---------------- */

export async function run(input, ctx) {
  ctx?.signal?.throwIfAborted?.();
  const rawPath = input?.path;
  if (typeof rawPath !== 'string' || rawPath === '') {
    const err = new Error('EXTRACT_DOCUMENT_NO_PATH:要给 path（要抽取的文档）');
    err.retryable = false;
    throw err;
  }
  const roots = readRootsOf(ctx);
  if (roots.length === 0) {
    const err = new Error('EXTRACT_DOCUMENT_NO_WORKSHOP:没有工作区根，读不到文档；先在工作区里跑，或设 AGENT_TOOLKIT_READ_ROOTS');
    err.retryable = false;
    throw err;
  }
  const resolved = realResolve(rawPath, roots[0].real);
  const allowed = roots.some((item) => isInside(resolved, item.real));
  if (!allowed) {
    const err = new Error(`PATH_OUTSIDE_WORKSHOP:${rawPath}（只能读工作区或 AGENT_TOOLKIT_READ_ROOTS 指定的目录）`);
    err.retryable = false;
    throw err;
  }

  let bytes;
  try {
    bytes = await fs.readFile(resolved, { signal: ctx?.signal });
  } catch (cause) {
    if (cause?.name === 'AbortError') throw cause;
    const err = new Error(`EXTRACT_DOCUMENT_READ_FAILED:${rawPath}:${cause?.code ?? 'read'}`);
    err.retryable = false;
    throw err;
  }
  if (bytes.length > LIMITS.maxBytes) {
    const err = new Error(`EXTRACT_DOCUMENT_TOO_LARGE:${bytes.length} 字节（上限 ${LIMITS.maxBytes}）`);
    err.retryable = false;
    throw err;
  }

  const format = detectFormat(bytes, resolved);
  if (format === null) {
    const err = new Error(`EXTRACT_DOCUMENT_UNSUPPORTED:${path.extname(resolved) || '(无扩展名)'}（目前支持 .pdf / .docx / .xlsx）`);
    err.retryable = false;
    throw err;
  }

  const warnings = [];
  let parsed;
  if (format === 'docx') parsed = docxExtract(bytes, warnings);
  else if (format === 'xlsx') parsed = xlsxExtract(bytes, warnings);
  else parsed = pdfExtract(bytes, warnings);

  // 总输出量上限：超了截断并明确告知（原文还在盘上，可以分段再抽）
  let text = parsed.text ?? '';
  let textTruncated = false;
  if (text.length > LIMITS.maxOutputChars) {
    text = text.slice(0, LIMITS.maxOutputChars);
    textTruncated = true;
    warnings.push(`TEXT_TRUNCATED:${parsed.text.length}`);
  }

  return {
    sourcePath: resolved,
    sourceSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    sourceBytes: bytes.length,
    format,
    extractorVersion: EXTRACTOR_VERSION,
    text,
    ...(parsed.pages ? { pages: parsed.pages, pageCount: parsed.pageCount } : {}),
    ...(parsed.sheets ? { sheets: parsed.sheets } : {}),
    ...(parsed.paragraphs ? { paragraphs: parsed.paragraphs } : {}),
    ...(parsed.tables ? { tables: parsed.tables } : {}),
    ...(parsed.scanned ? { scanned: true, extractable: false } : { extractable: true }),
    warnings: [...new Set(warnings)],
    textTruncated,
  };
}

export const contract = {
  id: 'extract-document',
  boundary: 'observe',
  effect: 'fs',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['path'],
    additionalProperties: false,
    properties: {
      path: { type: 'string', description: '要抽取的文档；相对路径以工作区根为基准。支持 .pdf / .docx / .xlsx' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['sourcePath', 'sourceSha256', 'format', 'extractorVersion', 'text', 'warnings'],
    additionalProperties: false,
    properties: {
      sourcePath: { type: 'string' },
      sourceSha256: { type: 'string' },
      sourceBytes: { type: 'number', minimum: 0 },
      format: { type: 'string', enum: ['pdf', 'docx', 'xlsx'] },
      extractorVersion: { type: 'string' },
      text: { type: 'string' },
      pages: {
        type: 'array',
        items: {
          type: 'object',
          required: ['page', 'text'],
          additionalProperties: false,
          properties: { page: { type: 'number' }, text: { type: 'string' } },
        },
      },
      pageCount: { type: 'number', minimum: 0 },
      sheets: {
        type: 'array',
        items: {
          type: 'object',
          required: ['name', 'rows', 'merges', 'truncated'],
          additionalProperties: false,
          properties: {
            name: { type: 'string' },
            headerRowIndex: { type: 'number' },
            columns: { type: 'array', items: { type: 'string' } },
            rows: {
              type: 'array',
              items: {
                type: 'object',
                required: ['rowIndex', 'cells'],
                additionalProperties: false,
                properties: {
                  rowIndex: { type: 'number' },
                  cells: { type: 'array', items: { type: 'string' } },
                },
              },
            },
            merges: { type: 'array', items: { type: 'string' } },
            truncated: { type: 'boolean' },
          },
        },
      },
      paragraphs: {
        type: 'array',
        items: {
          type: 'object',
          required: ['text'],
          additionalProperties: false,
          properties: { text: { type: 'string' }, heading: { type: 'number' } },
        },
      },
      tables: {
        type: 'array',
        items: {
          type: 'object',
          required: ['rows'],
          additionalProperties: false,
          properties: { rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } } },
        },
      },
      scanned: { type: 'boolean' },
      extractable: { type: 'boolean' },
      warnings: { type: 'array', items: { type: 'string' } },
      textTruncated: { type: 'boolean' },
    },
  },
  run,
};
