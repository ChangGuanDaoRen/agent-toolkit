// 能力 fill-template：把值填进模板字符串。
// 这是「化」里最基础的一个：不改内容、不判断，只做确定的替换。
// boundary=transform（不碰磁盘）、effect=pure。
//
// 语法只有一种：{{名字}}。没给值的占位符一律报错，不静默留空——
// 空值会让后面的模型步骤把「这里缺内容」当成「这里没有内容」，错得很隐蔽。
import { validate } from '../core/validate.mjs';

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.-]{1,64})\s*\}\}/g;

function valueOf(vars, name) {
  if (!vars || typeof vars !== 'object') return undefined;
  if (Object.hasOwn(vars, name)) return vars[name];
  // 支持一层 a.b 取值，够用且不会让人以为这里有完整表达式
  const dot = name.indexOf('.');
  if (dot > 0) {
    const head = vars[name.slice(0, dot)];
    const tail = name.slice(dot + 1);
    if (head && typeof head === 'object' && Object.hasOwn(head, tail)) return head[tail];
  }
  return undefined;
}

function stringify(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  // 数组：每项一行——最常见的用途是把 split-lines 切出来的条目拼回文本，
  // 以前直接 JSON 展开，模型拿到的是带引号和逗号的 JSON，不是人类可读的条目。
  if (Array.isArray(value)) return value.map((item) => stringify(item)).join(String.fromCharCode(10));
  // 对象：按 JSON 展开，模板里塞结构化数据时后面的 llm 步骤能直接读
  return JSON.stringify(value, null, 2);
}

export async function run(input) {
  const template = input?.template;
  const vars = input?.vars ?? {};
  if (typeof template !== 'string') throw new Error('TEMPLATE_MISSING');

  const used = [];
  const text = template.replace(PLACEHOLDER, (whole, name) => {
    const value = valueOf(vars, name);
    if (value === undefined || value === null) throw new Error(`TEMPLATE_MISSING_VAR:${name}`);
    used.push(name);
    return stringify(value);
  });

  return { text, used };
}

export const contract = {
  id: 'fill-template',
  boundary: 'transform',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['template'],
    additionalProperties: false,
    properties: {
      template: { type: 'string', description: '模板，占位符写成 {{名字}}' },
      vars: { type: 'object', description: '占位符取值表' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['text', 'used'],
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
      used: { type: 'array', items: { type: 'string' } },
    },
  },
  run,
};
