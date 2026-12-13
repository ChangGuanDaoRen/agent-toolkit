// 能力 encode-text：文本编码成 base64，纯计算，不碰磁盘。
// 与 decode-text 对称，补齐 llm-step → write-file 之间的缺口：
// 模型给的是 text，write-file 要的是 base64，中间没有这一环，llm-step 的输出就落不了盘。
import crypto from 'node:crypto';
export async function run(input, ctx) {
  ctx?.signal?.throwIfAborted?.();
  const text = input?.text;
  if (typeof text !== 'string') {
    const err = new Error('TEXT_INVALID');
    err.retryable = false;
    throw err;
  }
  const buf = Buffer.from(text, 'utf8');
  return {
    base64: buf.toString('base64'),
    bytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

export const contract = {
  id: 'encode-text',
  boundary: 'transform',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['text'],
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['base64', 'bytes', 'sha256'],
    additionalProperties: false,
    properties: {
      base64: { type: 'string' },
      bytes: { type: 'number', minimum: 0 },
      sha256: { type: 'string' },
    },
  },
  run,
};
