// 函数「切行」：把一段文本切成条目，去空行、去掉行首的项目符号。
// 纯「化」：不判断内容，只按形状切。以前这段逻辑藏在 extract 里，让 extract 同时干了「生」和「化」。
const BULLET = /^\s*(?:[-*•·>]|\d+[.)、])\s*/;

export async function run(input) {
  const text = input?.text;
  if (typeof text !== 'string' || text.trim() === '') throw new Error('SPLIT_NO_TEXT');

  const mode = input?.mode === 'blank' ? 'blank' : 'line';
  const keepBullet = input?.keepBullet === true;

  const raw = mode === 'blank'
    ? text.split(/\r?\n\s*\r?\n/)
    : text.split(/\r?\n/);

  const items = raw
    .map((line) => (keepBullet ? line.trim() : line.replace(BULLET, '').trim()))
    .filter((line) => line !== '');

  const limit = Number(input?.limit) > 0 ? Math.floor(Number(input.limit)) : null;
  const lines = limit === null ? items : items.slice(0, limit);

  return { lines, count: lines.length, truncated: limit !== null && items.length > limit };
}

export const contract = {
  id: 'split-lines',
  boundary: 'transform',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['text'],
    additionalProperties: false,
    properties: {
      text: { type: 'string', description: '要切的文本' },
      mode: { type: 'string', enum: ['line', 'blank'], description: '按行切（默认）还是按空行切段' },
      keepBullet: { type: 'boolean', description: '保留行首项目符号，默认去掉' },
      limit: { type: 'number', minimum: 1, description: '最多保留几条' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['lines', 'count', 'truncated'],
    additionalProperties: false,
    properties: {
      lines: { type: 'array', items: { type: 'string' } },
      count: { type: 'number', minimum: 0 },
      truncated: { type: 'boolean' },
    },
  },
  run,
};
