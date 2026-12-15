// 能力 slice-text：按标题或行号从长文里切一段。
// 「化」的一种：不改内容，只选范围。按标题切是长文工作流最常用的——
// 一份报告要拆成几节分别校对时，先切再交给 judge。
// boundary=transform（不碰磁盘）、effect=pure。
function splitLines(text) {
  return String(text ?? '').split(/\r?\n/);
}

function headingLevel(line) {
  const match = /^(#{1,6})\s+\S/.exec(line);
  return match ? match[1].length : 0;
}

export async function run(input) {
  const text = input?.text;
  if (typeof text !== 'string') throw new Error('SLICE_NO_TEXT');
  const lines = splitLines(text);
  const heading = typeof input?.heading === 'string' ? input.heading.trim() : '';

  let from = 0;
  let to = lines.length;

  if (heading !== '') {
    const startIndex = lines.findIndex((line) => {
      if (headingLevel(line) === 0) return false;
      return line.replace(/^#{1,6}\s+/, '').trim() === heading;
    });
    if (startIndex === -1) throw new Error(`SLICE_HEADING_NOT_FOUND:${heading}`);
    const level = headingLevel(lines[startIndex]);
    from = startIndex;
    to = lines.length;
    for (let index = startIndex + 1; index < lines.length; index += 1) {
      const next = headingLevel(lines[index]);
      if (next > 0 && next <= level) { to = index; break; }
    }
  } else {
    const startLine = Number(input?.startLine ?? 1);
    const endLine = Number(input?.endLine ?? lines.length);
    if (!Number.isInteger(startLine) || startLine < 1) throw new Error('SLICE_BAD_START:startLine 必须是正整数');
    if (!Number.isInteger(endLine) || endLine < startLine) throw new Error('SLICE_BAD_END:endLine 必须不小于 startLine');
    from = startLine - 1;
    to = Math.min(lines.length, endLine);
  }

  const sliced = lines.slice(from, to);
  const body = sliced.join(String.fromCharCode(10));
  return {
    text: body,
    fromLine: from + 1,
    toLine: to,
    lines: sliced.length,
  };
}

export const contract = {
  id: 'slice-text',
  boundary: 'transform',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['text'],
    additionalProperties: false,
    properties: {
      text: { type: 'string', description: '要切的整段文本' },
      heading: { type: 'string', description: '按标题切：从该标题行到下一个同级或更高级标题之前' },
      startLine: { type: 'number', description: '按行号切：起始行，1 起' },
      endLine: { type: 'number', description: '按行号切：结束行（含）' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['text', 'fromLine', 'toLine', 'lines'],
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
      fromLine: { type: 'number', minimum: 1 },
      toLine: { type: 'number', minimum: 1 },
      lines: { type: 'number', minimum: 0 },
    },
  },
  run,
};
