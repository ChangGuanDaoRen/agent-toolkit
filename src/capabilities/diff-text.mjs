// 能力 diff-text：两段文本的统一 diff，boundary=transform、writes=false、effect=pure。
// 用途：代码 / 配置 / 文档被改过之后，机械地看「到底改了什么」。
// 以前 replace-text 只回 count 与 changed，改了三处还是三百处看不出来。
//
// 不调模型、不碰磁盘。输出有上限：大文件不生成超大 diff，超了就给统计与截断标识。
import crypto from 'node:crypto';

// 为了提高可读性，按行切；行尾不统一时按调用方要求归一化比较。
function splitLines(text) {
  if (text === '') return [];
  // 保留每行内容，去掉行尾 \r（比较时统一成 LF）
  return text.replace(/\r\n/g, '\n').split('\n');
}

const DEFAULT_MAX_LINES = 400;

/** LCS 表太大时退化成「整块替换」：不追求最省行，只保证正确与有界。 */
function diffLines(a, b, limit) {
  // 先剥掉公共前缀与后缀，多数改动只动中间一小段
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  // LCS 的 DP 是 O(n*m)：两边都很大时不做，直接记成删除 + 增加
  if (midA.length * midB.length > limit) {
    const ops = [];
    for (const line of midA) ops.push(`-${line}`);
    for (const line of midB) ops.push(`+${line}`);
    return { ops, fallback: true, prefix: a.slice(0, start), suffix: a.slice(endA) };
  }

  const table = Array.from({ length: midA.length + 1 }, () => new Array(midB.length + 1).fill(0));
  for (let i = midA.length - 1; i >= 0; i -= 1) {
    for (let j = midB.length - 1; j >= 0; j -= 1) {
      table[i][j] = midA[i] === midB[j]
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < midA.length && j < midB.length) {
    if (midA[i] === midB[j]) { ops.push(` ${midA[i]}`); i += 1; j += 1; continue; }
    if (table[i + 1][j] >= table[i][j + 1]) { ops.push(`-${midA[i]}`); i += 1; } else { ops.push(`+${midB[j]}`); j += 1; }
  }
  while (i < midA.length) { ops.push(`-${midA[i]}`); i += 1; }
  while (j < midB.length) { ops.push(`+${midB[j]}`); j += 1; }
  return { ops, fallback: false, prefix: a.slice(0, start), suffix: a.slice(endA) };
}

export async function run(input) {
  const oldText = input?.oldText;
  const newText = input?.newText;
  if (typeof oldText !== 'string' || typeof newText !== 'string') {
    const err = new Error('DIFF_NEEDS_TEXTS:oldText 与 newText 都必须是字符串');
    err.retryable = false;
    throw err;
  }
  // 默认保留原始差异语义：CRLF 与 LF 不同就算改了。
  // normalizeNewlines=true 时才按行比较（把 \r\n 当作 \n），用于「只想知道内容改没改」。
  const normalize = input?.normalizeNewlines === true;
  const oldNorm = normalize ? oldText.replace(/\r\n/g, '\n') : oldText;
  const newNorm = normalize ? newText.replace(/\r\n/g, '\n') : newText;

  if (oldNorm === newNorm) {
    return {
      equal: true,
      changed: false,
      addedLines: 0,
      removedLines: 0,
      changedLines: 0,
      diff: '',
      truncated: false,
      oldSha256: crypto.createHash('sha256').update(oldText).digest('hex'),
      newSha256: crypto.createHash('sha256').update(newText).digest('hex'),
      normalizeNewlines: normalize,
    };
  }

  const a = splitLines(oldNorm);
  const b = splitLines(newNorm);
  const maxLines = Number.isInteger(input?.maxLines) && input.maxLines > 0
    ? Math.min(5000, input.maxLines)
    : DEFAULT_MAX_LINES;

  const { ops, fallback } = diffLines(a, b, 250_000);
  // 统计：以「连续块」为单位判断修改，而不是把每个 -/+ 各算一次
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index];
    if (op.startsWith('+')) added += 1;
    else if (op.startsWith('-')) {
      removed += 1;
      if (ops[index + 1]?.startsWith('+')) changed += 1;
    }
  }

  const normalizedA = a;
  // 生成带行号的统一 diff（hunk 头用 @@）
  const rendered = [];
  let oldLine = 1;
  let newLine = 1;
  for (const op of ops) {
    const sign = op[0];
    const rest = op.slice(1);
    if (sign === ' ') { rendered.push(` ${String(oldLine).padStart(5)} ${rest}`); oldLine += 1; newLine += 1; continue; }
    if (sign === '-') { rendered.push(`-${String(oldLine).padStart(5)} ${rest}`); oldLine += 1; continue; }
    rendered.push(`+${String(newLine).padStart(5)} ${rest}`); newLine += 1;
  }
  const truncated = rendered.length > maxLines;
  const diff = truncated
    ? `${rendered.slice(0, maxLines).join('\n')}\n…（还有 ${rendered.length - maxLines} 行未显示，可调大 maxLines）`
    : rendered.join('\n');

  return {
    equal: false,
    changed: true,
    addedLines: added,
    removedLines: removed,
    changedLines: changed,
    diff,
    truncated,
    oldLineCount: normalizedA.length,
    newLineCount: b.length,
    oldSha256: crypto.createHash('sha256').update(oldText).digest('hex'),
    newSha256: crypto.createHash('sha256').update(newText).digest('hex'),
    normalizeNewlines: normalize,
    ...(fallback ? { fallback: true } : {}),
  };
}

export const contract = {
  id: 'diff-text',
  boundary: 'transform',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['oldText', 'newText'],
    additionalProperties: false,
    properties: {
      oldText: { type: 'string', description: '改动前的文本' },
      newText: { type: 'string', description: '改动后的文本' },
      normalizeNewlines: { type: 'boolean', description: 'true 时把 CRLF 与 LF 视为同一种换行再比；默认 false（保留原始差异）' },
      maxLines: { type: 'integer', minimum: 1, maximum: 5000, description: 'diff 最多输出几行，默认 400' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['equal', 'changed', 'addedLines', 'removedLines', 'changedLines', 'diff', 'truncated', 'oldSha256', 'newSha256', 'normalizeNewlines'],
    additionalProperties: false,
    properties: {
      equal: { type: 'boolean' },
      changed: { type: 'boolean' },
      addedLines: { type: 'number', minimum: 0 },
      removedLines: { type: 'number', minimum: 0 },
      changedLines: { type: 'number', minimum: 0 },
      diff: { type: 'string' },
      truncated: { type: 'boolean' },
      oldLineCount: { type: 'number', minimum: 0 },
      newLineCount: { type: 'number', minimum: 0 },
      oldSha256: { type: 'string' },
      newSha256: { type: 'string' },
      normalizeNewlines: { type: 'boolean' },
      fallback: { type: 'boolean' },
    },
  },
  run,
};
