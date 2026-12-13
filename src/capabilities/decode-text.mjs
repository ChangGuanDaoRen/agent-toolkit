// 能力 decode-text：把 base64 解成文本，纯计算，不碰磁盘。
// boundary=transform（不写）、writes=false、effect=pure。
// 非法 UTF-8 直接抛 NOT_UTF8，不返回带替换符的假文本。
export async function run(input, ctx) {
  ctx?.signal?.throwIfAborted?.();
  const buf = Buffer.from(input?.base64 ?? '', 'base64');

  // 先严格解一遍：解不出来就是非法字节
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new Error('NOT_UTF8');
  }

  // 再用 Buffer 复核一次，防 BOM / 半个码点之类的边角差异
  if (!Buffer.from(text, 'utf8').equals(buf)) {
    throw new Error('NOT_UTF8');
  }

  return { text };
}

export const contract = {
  id: 'decode-text',
  boundary: 'transform',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['base64'],
    additionalProperties: false,
    properties: {
      base64: { type: 'string' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['text'],
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
    },
  },
  run,
};
