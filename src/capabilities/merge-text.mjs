// 能力 merge-text：把多段文本按分隔符拼成一段。
// 长文工作流里最常见的「化」：三份提炼、几段草稿，先合并再交给 draft 或 judge。
// boundary=transform（不碰磁盘）、effect=pure。
export async function run(input) {
  const raw = input?.parts;
  if (!Array.isArray(raw)) throw new Error('MERGE_NO_PARTS:parts 必须是数组');
  const parts = raw.map((item) => String(item ?? '')).filter((item) => item !== '');
  if (parts.length === 0) throw new Error('MERGE_EMPTY:所有段落都是空字符串');
  const separator = typeof input?.separator === 'string' ? input.separator : String.fromCharCode(10, 10);
  const text = parts.join(separator);
  return { text, parts: parts.length, chars: text.length };
}

export const contract = {
  id: 'merge-text',
  boundary: 'transform',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['parts'],
    additionalProperties: false,
    properties: {
      parts: { type: 'array', items: { type: 'string' }, minItems: 1, description: '要合并的段落，空串会被跳过' },
      separator: { type: 'string', description: '分隔符，默认两个换行' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['text', 'parts', 'chars'],
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
      parts: { type: 'number', minimum: 0 },
      chars: { type: 'number', minimum: 0 },
    },
  },
  run,
};
