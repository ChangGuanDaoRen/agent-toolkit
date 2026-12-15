// 能力 replace-text：按锚点改文本，返回改后的整段与替换次数。
// 「化」的一种：确定的字符串替换，不调模型。工作流里做「统一术语」「改口径」这类小事，
// 以前只能自己拼正则或用模型，现在一步做完。
// boundary=transform（不碰磁盘）、effect=pure。
//
// 换行：锚点里写的换行可能与原文不一致（一边 CRLF 一边 LF），逐字匹配会 count=0，
// 看起来像「锚点没命中」。matchNewlines 两个取值：
//   exact（默认）：逐字匹配，保持原来的语义；
//   auto：匹配时把 CRLF/LF 视为同一种换行，但写回时保留「原文自己的换行风格」。
// auto 只放宽换行，不放宽空格与其他字符——避免「看起来一样」被当成命中。

/** 按行拆分并记下原文用的是哪种换行（0 表示没有换行）。 */
function newlineStyle(text) {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  if (crlf === 0 && lf === 0) return null;
  return crlf >= lf ? '\r\n' : '\n';
}

/** 把锚点里的换行统一成原文用的那一种，这样逐字匹配能对上。 */
function alignNewlines(needle, style) {
  const unified = needle.replace(/\r\n/g, '\n');
  if (style === '\r\n') return unified.replace(/\n/g, '\r\n');
  return unified;
}

/**
 * 换行宽松匹配：锚点里的每个换行位置允许匹配 \r\n 或 \n（原文混合换行也能全部命中）。
 * 只放宽换行，其他字符仍逐字对——空格、全角半角都不放宽，避免「看起来一样」被当成命中。
 * 返回所有命中区间 [{ index, length }]，第二条起按原文真实长度算，不会串位。
 */
function findLooseNewlineMatches(text, needle) {
  if (needle === '') return [];
  const unified = needle.replace(/\r\n/g, '\n');
  const parts = unified.split('\n');
  const source = parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\r?\n');
  const regex = new RegExp(source, 'g');
  const matches = [];
  let match;
  while ((match = regex.exec(text)) !== null) {
    matches.push({ index: match.index, length: match[0].length });
    // 空串匹配时手动前进，避免死循环
    if (match[0].length === 0) regex.lastIndex += 1;
  }
  return matches;
}

function replaceAll(text, needle, replacement) {
  // split/join 会被替换串里的 $ 之类按字面处理（不是正则），这里正好要字面
  return text.split(needle).join(replacement);
}

export async function run(input) {
  const text = input?.text;
  const from = input?.from;
  const to = input?.to;
  if (typeof text !== 'string') throw new Error('REPLACE_NO_TEXT');
  if (typeof from !== 'string' || from === '') throw new Error('REPLACE_EMPTY_FROM');
  if (typeof to !== 'string') throw new Error('REPLACE_NO_TO');

  const mode = input?.matchNewlines === 'auto' ? 'auto' : 'exact';
  const all = input?.all === true;
  const style = mode === 'auto' ? newlineStyle(text) : null;
  // auto：在原文上做换行宽松定位（CRLF 与 LF 都算），写回时把替换串的换行改成原文主风格。
  // 不能只把锚点对齐成某一种换行：原文自己就是混合换行时那样只命中一半。
  if (mode === 'auto') {
    const hits = findLooseNewlineMatches(text, from);
    const styleOut = style ?? '\n';
    const replacement = replaceAll(replaceAll(to, '\r\n', '\n'), '\n', styleOut);
    if (hits.length === 0) {
      return { text, count: 0, changed: false, matchNewlines: 'auto', newlineStyle: style === '\r\n' ? 'crlf' : style === '\n' ? 'lf' : 'none' };
    }
    if (hits.length > 1 && !all) throw new Error(`REPLACE_NOT_UNIQUE:锚点命中 ${hits.length} 处，加长锚点或传 all=true`);
    const chosen = all ? hits : [hits[0]];
    // 从后往前替换，前面的下标才不会被改动的长度影响
    let next = text;
    for (const hit of [...chosen].reverse()) {
      next = next.slice(0, hit.index) + replacement + next.slice(hit.index + hit.length);
    }
    return {
      text: next,
      count: chosen.length,
      changed: true,
      matchNewlines: 'auto',
      newlineStyle: style === '\r\n' ? 'crlf' : style === '\n' ? 'lf' : 'none',
    };
  }
  const effectiveFrom = from;
  const effectiveTo = to;

  const count = text.split(effectiveFrom).length - 1;
  if (count === 0) {
    return { text, count: 0, changed: false, matchNewlines: mode, newlineStyle: style === '\r\n' ? 'crlf' : style === '\n' ? 'lf' : 'none' };
  }
  if (count > 1 && !all) throw new Error(`REPLACE_NOT_UNIQUE:锚点命中 ${count} 处，加长锚点或传 all=true`);

  const next = all ? replaceAll(text, effectiveFrom, effectiveTo) : text.replace(effectiveFrom, () => effectiveTo);
  return {
    text: next,
    count: all ? count : 1,
    changed: true,
    matchNewlines: mode,
    newlineStyle: style === '\r\n' ? 'crlf' : style === '\n' ? 'lf' : 'none',
  };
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
      matchNewlines: {
        type: 'string',
        enum: ['exact', 'auto'],
        description: 'exact（默认）逐字匹配；auto 把 CRLF/LF 视为同一种换行，写回时保留原文风格',
      },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['text', 'count', 'changed', 'matchNewlines'],
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
      count: { type: 'number', minimum: 0 },
      changed: { type: 'boolean' },
      matchNewlines: { type: 'string', enum: ['exact', 'auto'] },
      newlineStyle: { type: 'string' },
    },
  },
  run,
};
