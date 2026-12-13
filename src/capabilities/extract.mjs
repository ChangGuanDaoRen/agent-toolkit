// 函数「提炼」：把一批材料压成要点。
// 系统提示词写在这个函数里，是它的一部分；调用方只能给「这次提炼什么口径」。
// boundary=transform（不碰磁盘）、effect=net（要模型）、可重试（同样的输入重跑不改变世界）。
import crypto from 'node:crypto';
import { complete } from '../core/llm-client.mjs';

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

const SYSTEM = `你是提炼器。输入里给你一批原始材料，你的唯一任务是把它们压成更短、更准的要点。
如果输入里给了「输出形状」，以输出形状为准（结构化抽取时输出 JSON，不再一行一条）。

输出契约：
1. 一行一条，每条独立可读，不依赖上下文。
2. 每条只讲一个事实、一条要求或一个结论，不合并两件事。
3. 保留原始材料里的数字、单位、专有名词；不换算、不四舍五入、不补全缺失值。
4. 材料里没写的，不补；材料里矛盾的，原样列出并标注「材料内部不一致」。

禁止：
- 不许写导语、总结句、客套话、「以上」这类收尾。
- 不许加自己的解释、评价、建议。
- 不许改写术语，不许把具体数字换成「大幅」「显著」。
- 不许输出 Markdown 装饰。`;

export async function run(input, ctx) {
  const material = input?.material;
  const focus = input?.focus;
  const maxPoints = Number(input?.maxPoints);
  const schema = input?.schema;

  if (typeof material !== 'string' || material.trim() === '') throw new Error('EXTRACT_NO_MATERIAL');
  if (schema !== undefined && (schema === null || typeof schema !== 'object' || Array.isArray(schema))) {
    throw new Error('EXTRACT_BAD_SCHEMA:要一个 JSON Schema 对象');
  }

  const parts = [
    typeof focus === 'string' && focus.trim() !== '' ? `本次口径（只影响提炼定位，不改上面的契约）：${focus.trim()}` : '',
    // 给了 schema 就是结构化抽取：不再要求「一行一条」，形状由 schema 定
    schema ? '输出形状：按调用方给的 JSON Schema 输出，一个 JSON 值。' : '',
    !schema && Number.isFinite(maxPoints) && maxPoints > 0 ? `条数上限：${Math.floor(maxPoints)} 条` : '',
    '材料：',
    material,
  ].filter(Boolean);

  const result = await complete({
    system: SYSTEM,
    user: parts.join(String.fromCharCode(10)),
    ...(schema ? { schema } : {}),
    ...(typeof input?.model === 'string' ? { model: input.model } : {}),
    ...(typeof input?.role === 'string' ? { role: input.role } : {}),
    ...(typeof input?.maxTokens === 'number' ? { maxTokens: input.maxTokens } : {}),
    config: ctx?.config,
  });

  // 给了 schema：text 也统一成解析后的规范 JSON（缩进两格），下游直接可写盘。
  // outputSha256 必须按「最终给出去的那段文本」算；拿模型原始返回的哈希，
  // 下游 verify-data 按交付文本复算就对不上。
  if (schema) {
    const text = JSON.stringify(result.json, null, 2);
    return {
      text,
      data: result.json,
      model: result.model,
      usage: result.usage,
      promptSha256: result.promptSha256,
      outputSha256: sha256(text),
    };
  }

  // 只给原样文本；要切成条目由 split-lines 做（那是「化」，不是「生」）。
  // 条数上限是硬约束：模型不数条数，超了就按行截，不多留。
  let text = result.text.trim();
  if (Number.isFinite(maxPoints) && maxPoints > 0) {
    const lines = text.split(String.fromCharCode(10)).filter((line) => line.trim() !== '');
    if (lines.length > Math.floor(maxPoints)) text = lines.slice(0, Math.floor(maxPoints)).join(String.fromCharCode(10));
  }

  // 去空白、按条数截断之后，最终文本已经不是模型原文：哈希按最终文本重算。
  return {
    text,
    model: result.model,
    usage: result.usage,
    promptSha256: result.promptSha256,
    outputSha256: sha256(text),
  };
}

export const contract = {
  id: 'extract',
  boundary: 'transform',
  effect: 'net',
  reversible: true,
  writes: false,
  timeoutMs: 180_000,
  inputSchema: {
    type: 'object',
    required: ['material'],
    additionalProperties: false,
    properties: {
      material: { type: 'string', description: '要提炼的原始材料' },
      focus: { type: 'string', description: '本次口径（教材要求、历史习惯、实测数据…）' },
      maxPoints: { type: 'number', minimum: 1, description: '条数上限（只在没给 schema 时生效）' },
      schema: { type: 'object', description: '结构化抽取用的 JSON Schema；给了就输出符合它的 JSON 值，不走「一行一条」' },
      model: { type: 'string' },
      role: { type: 'string', enum: ['general', 'reasoning', 'coding', 'vision', 'long_context', 'extraction', 'judge'], description: '任务级角色：按 config 的 llm.roles 选模型；显式给 model 时 model 优先' },
      maxTokens: { type: 'integer', minimum: 1 },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['text', 'model', 'usage'],
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
      data: { description: '给了 schema 时：解析并校验通过的 JSON 值（对象或数组）' },
      model: { type: 'string' },
      usage: { type: 'object' },
      promptSha256: { type: 'string' },
      outputSha256: { type: 'string' },
    },
  },
  run,
};
