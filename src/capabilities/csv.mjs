// 能力 csv-parse / csv-build：真 CSV 解析与生成。
// 不能 split(',')：字段内逗号、引号转义、字段内换行、UTF-8 BOM、空值、行列数不一致，
// 这几样里任何一条用 split 都会读错，而读错的表格往往到交付时才被发现。
//
// boundary=transform、effect=pure：只处理文本，不碰磁盘（要落盘用 write-file / append-file）。
// 不做「猜测型」修复：列数不一致如实返回，不悄悄补齐或截断。

const BOM = '\ufeff';

/** RFC 4180 风格的解析：支持双引号包裹、"" 转义、字段内逗号与换行。 */
export function parseCsv(text, { delimiter = ',', quote = '"' } = {}) {
  if (typeof text !== 'string') throw new Error('CSV_NO_TEXT');
  let body = text;
  if (body.startsWith(BOM)) body = body.slice(1);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let index = 0;
  let sawQuote = false;

  const pushField = () => {
    row.push(sawQuote ? field : field);
    field = '';
    sawQuote = false;
  };
  const pushRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };

  while (index < body.length) {
    const ch = body[index];
    if (inQuotes) {
      if (ch === quote) {
        if (body[index + 1] === quote) { field += quote; index += 2; continue; }
        inQuotes = false;
        index += 1;
        continue;
      }
      field += ch;
      index += 1;
      continue;
    }
    if (ch === quote) { inQuotes = true; sawQuote = true; index += 1; continue; }
    if (ch === delimiter) { pushField(); index += 1; continue; }
    if (ch === '\r') {
      // CRLF 与单独 CR 都当行尾
      if (body[index + 1] === '\n') index += 1;
      pushRow();
      index += 1;
      continue;
    }
    if (ch === '\n') { pushRow(); index += 1; continue; }
    field += ch;
    index += 1;
  }
  // 最后一行为空（尾随换行）时不额外产生一行空记录
  if (field !== '' || row.length > 0) pushRow();

  // 去掉完全空的行（只有末尾换行造成的那种）
  return rows.filter((item) => !(item.length === 1 && item[0] === ''));
}

export async function runParse(input) {
  const text = input?.text;
  if (typeof text !== 'string') {
    const err = new Error('CSV_NO_TEXT:要给 text（CSV 文本）');
    err.retryable = false;
    throw err;
  }
  const delimiter = typeof input?.delimiter === 'string' && input.delimiter !== '' ? input.delimiter : ',';
  const rows = parseCsv(text, { delimiter });
  const hasHeader = input?.header !== false;
  const header = hasHeader && rows.length > 0 ? rows[0] : [];
  const dataRows = hasHeader ? rows.slice(1) : rows;
  // 行列数不一致如实报，不补齐
  const widths = new Set(dataRows.map((row) => row.length));
  const expectedWidth = header.length > 0 ? header.length : (dataRows[0]?.length ?? 0);
  const ragged = expectedWidth > 0 ? dataRows.filter((row) => row.length !== expectedWidth).length : 0;

  const records = dataRows.map((row) => {
    if (header.length === 0) return row;
    const record = {};
    for (let i = 0; i < header.length; i += 1) record[header[i]] = row[i] ?? '';
    return record;
  });

  return {
    header,
    rows: records,
    rowCount: dataRows.length,
    columnCount: expectedWidth,
    consistent: ragged === 0,
    raggedRows: ragged,
    delimiter,
    hadBom: typeof text === 'string' && text.startsWith(BOM),
  };
}

/** 生成 CSV：字段需要时加引号（含分隔符、引号、换行、或首尾空格）。 */
function encodeField(value, delimiter, quote) {
  const text = value === null || value === undefined ? '' : String(value);
  const needsQuote = text.includes(delimiter) || text.includes(quote) || /[\r\n]/.test(text) || text !== text.trim();
  if (!needsQuote) return text;
  return `${quote}${text.split(quote).join(quote + quote)}${quote}`;
}

export async function runBuild(input) {
  const rows = input?.rows;
  if (!Array.isArray(rows)) {
    const err = new Error('CSV_BUILD_NO_ROWS:要给 rows（二维数组，或对象数组 + columns）');
    err.retryable = false;
    throw err;
  }
  const delimiter = typeof input?.delimiter === 'string' && input.delimiter !== '' ? input.delimiter : ',';
  const quote = typeof input?.quote === 'string' && input.quote !== '' ? input.quote : '"';
  const bom = input?.bom === true;
  const columns = Array.isArray(input?.columns) ? input.columns : null;

  const lines = [];
  // 对象数组：先写表头（columns 显式给的优先，否则用第一条对象的键）
  if (rows.length > 0 && rows[0] !== null && typeof rows[0] === 'object' && !Array.isArray(rows[0])) {
    const header = columns ?? Object.keys(rows[0]);
    lines.push(header.map((key) => encodeField(key, delimiter, quote)).join(delimiter));
    for (const row of rows) {
      lines.push(header.map((key) => encodeField(row?.[key], delimiter, quote)).join(delimiter));
    }
    return { text: (bom ? BOM : '') + lines.join('\n'), rowCount: rows.length + 1, columnCount: header.length, delimiter };
  }

  // 二维数组：原样写出，列数不一致由调用方自己负责（不悄悄补齐）
  let columnCount = 0;
  for (const row of rows) {
    if (!Array.isArray(row)) {
      const err = new Error('CSV_BUILD_BAD_ROW:二维数组模式下每一行都要是数组');
      err.retryable = false;
      throw err;
    }
    columnCount = Math.max(columnCount, row.length);
    lines.push(row.map((cell) => encodeField(cell, delimiter, quote)).join(delimiter));
  }
  return { text: (bom ? BOM : '') + lines.join('\n'), rowCount: rows.length, columnCount, delimiter };
}

const CSV_INPUT = {
  type: 'object',
  required: ['text'],
  additionalProperties: false,
  properties: {
    text: { type: 'string', description: 'CSV 文本（可带 BOM）' },
    delimiter: { type: 'string', description: '分隔符，默认逗号' },
    header: { type: 'boolean', description: 'false 表示第一行也是数据；默认 true' },
  },
};

export const parseContract = {
  id: 'csv-parse',
  boundary: 'transform',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: CSV_INPUT,
  outputSchema: {
    type: 'object',
    required: ['header', 'rows', 'rowCount', 'columnCount', 'consistent', 'raggedRows', 'delimiter'],
    additionalProperties: false,
    properties: {
      header: { type: 'array', items: { type: 'string' } },
      rows: { type: 'array' },
      rowCount: { type: 'number', minimum: 0 },
      columnCount: { type: 'number', minimum: 0 },
      consistent: { type: 'boolean' },
      raggedRows: { type: 'number', minimum: 0 },
      delimiter: { type: 'string' },
      hadBom: { type: 'boolean' },
    },
  },
  run: runParse,
};

export const buildContract = {
  id: 'csv-build',
  boundary: 'transform',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['rows'],
    additionalProperties: false,
    properties: {
      rows: { type: 'array', description: '二维数组（含表头）或对象数组（配合 columns）' },
      columns: { type: 'array', items: { type: 'string' }, description: '对象数组的表头与字段顺序' },
      delimiter: { type: 'string', description: '分隔符，默认逗号' },
      quote: { type: 'string', description: '引号字符，默认双引号' },
      bom: { type: 'boolean', description: 'true 时输出以 UTF-8 BOM 开头（Excel 友好）' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['text', 'rowCount', 'columnCount', 'delimiter'],
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
      rowCount: { type: 'number', minimum: 0 },
      columnCount: { type: 'number', minimum: 0 },
      delimiter: { type: 'string' },
    },
  },
  run: runBuild,
};
