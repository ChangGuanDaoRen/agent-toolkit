// 能力 replace-text：按锚点改文本，返回改后的整段与替换次数。
// 「化」的一种：确定的字符串替换，不调模型。工序里做「统一术语」「改口径」这类小事，
// 以前只能自己拼正则或用模型，现在一步做完。
// boundary=transform（不碰磁盘）、effect=pure。
export async function run(input) {
  const text = input?.text;
  const from = input?.from;
  const to = input?.to;
  if (typeof text !== 'string') throw new Error('REPLACE_NO_TEXT');
  if (typeof from !== 'string' || from === '') throw new Error('REPLACE_EMPTY_FROM');
  if (typeof to !== 'string') throw new Error('REPLACE_NO_TO');

  const all = input?.all === true;
  const count = text.split(from).length - 1;
  if (count === 0) return { text, count: 0, changed: false };
  if (count > 1 && !all) throw new Error(`REPLACE_NOT_UNIQUE:锚点命中 ${count} 处，加长锚点或传 all=true`);

  const next = all ? text.split(from).join(to) : text.replace(from, to);
  return { text: next, count: all ? count : 1, changed: true };
}

export const contract = {
  id: 'replace-text',
  boundary: 'transform',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['text', 'from', 'to'],
    additionalProperties: false,
    properties: {
      text: { type: 'string', description: '原文' },
      from: { type: 'string', description: '要被替换的原文，必须逐字一致' },
      to: { type: 'string', description: '替换成什么；空串表示删掉' },
      all: { type: 'boolean', description: 'true 时替换全部；默认要求唯一' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['text', 'count', 'changed'],
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
      count: { type: 'number', minimum: 0 },
      changed: { type: 'boolean' },
    },
  },
  run,
};
