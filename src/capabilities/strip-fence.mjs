// 函数「剥壳」：把模型输出外面那层代码块或说明文字去掉，只留正文。
// 这是纯粹的「化」：输入文本，输出文本，不判断内容对不对。
// 以前这段逻辑藏在 draw 里，让 draw 同时干了「生」和「化」两件事，所以挪出来。
const FENCE = /^```[a-zA-Z]*\s*\r?\n([\s\S]*?)\r?\n```$/;

export async function run(input) {
  const text = input?.text;
  if (typeof text !== 'string' || text.trim() === '') throw new Error('STRIP_NO_TEXT');

  const trimmed = text.trim();
  const fenced = FENCE.exec(trimmed);
  let body = fenced ? fenced[1].trim() : trimmed;
  let stripped = fenced !== null;

  // 给了 marker（例如 svg）就只保留 marker 包住的那一段
  const marker = input?.marker;
  if (typeof marker === 'string' && marker !== '') {
    const start = body.indexOf(`<${marker}`);
    const end = body.lastIndexOf(`</${marker}>`);
    if (start !== -1 && end > start) {
      const stop = end + marker.length + 3; // </marker> 的收尾
      if (start > 0 || stop < body.length) stripped = true;
      body = body.slice(start, stop);
    } else if (input?.require === true) {
      throw new Error(`STRIP_MARKER_NOT_FOUND:${marker}`);
    }
  }

  return { text: body, stripped, chars: body.length };
}

export const contract = {
  id: 'strip-fence',
  boundary: 'transform',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['text'],
    additionalProperties: false,
    properties: {
      text: { type: 'string', description: '模型原始输出' },
      marker: { type: 'string', description: '只留这个标签包住的一段，例如 svg' },
      require: { type: 'boolean', description: '找不到 marker 时是否直接失败，默认否' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['text', 'stripped', 'chars'],
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
      stripped: { type: 'boolean' },
      chars: { type: 'number', minimum: 0 },
    },
  },
  run,
};
