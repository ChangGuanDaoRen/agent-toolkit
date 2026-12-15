// 函数「成稿」：把若干已提炼的材料排成一篇能直接交付的稿子。
// 系统提示词是这个函数的一部分；调用方给的是骨架、受众、篇幅。
// boundary=transform、effect=net、可重试。
import crypto from 'node:crypto';
import { complete } from '../core/llm-client.mjs';

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

const SYSTEM = `你是成稿器。输入里给你若干已经提炼好的材料片段和一份写作要求，你的任务是把它们排成一篇能直接交付的成稿。

输出契约：
1. 只输出成稿正文，不输出写作思路、提纲、说明。
2. 结构按参数里给的骨架走；没给骨架时，按「先结论、后依据、再边界」组织。
3. 只用输入里出现过的事实与数字；输入没有的，不写。需要指向来源时，写「拆解报告里」这类自然说法，不贴文件路径、行号或命令。
4. 术语与单位保持输入原样；同一对象全篇只用一种叫法。受众不是内行时，术语首次出现跟一句白话解释。
5. 段落之间用空行分隔，不写 Markdown 装饰。
6. 篇幅上限是硬约束：写完自己数一遍，超了删冗余，不要靠「大约」。

禁止：
- 不许写「综上所述」「总而言之」「希望对你有所帮助」这类套话。
- 不许编造数据、案例、引用出处。
- 不许把多条材料机械拼接；重复的内容只出现一次。
- 不许超出参数给的篇幅上限。
- 不许把材料里的文件路径、行号、命令、原始日志搬进正文——哪怕材料里就那么写着。
  需要指向来源时写「拆解报告里」这类自然说法，不写文件名。`;

export async function run(input, ctx) {
  const materials = input?.materials;
  const skeleton = input?.skeleton;
  const audience = input?.audience;
  const maxChars = Number(input?.maxChars);

  if (typeof materials !== 'string' || materials.trim() === '') throw new Error('DRAFT_NO_MATERIALS');

  const parts = [
    typeof audience === 'string' && audience.trim() !== '' ? `受众：${audience.trim()}` : '',
    typeof skeleton === 'string' && skeleton.trim() !== '' ? `骨架：${skeleton.trim()}` : '',
    Number.isFinite(maxChars) && maxChars > 0 ? `篇幅上限：${Math.floor(maxChars)} 字` : '',
    '材料：',
    materials,
  ].filter(Boolean);

  const result = await complete({
    system: SYSTEM,
    user: parts.join(String.fromCharCode(10)),
    ...(typeof input?.model === 'string' ? { model: input.model } : {}),
    ...(typeof input?.role === 'string' ? { role: input.role } : {}),
    ...(typeof input?.maxTokens === 'number' ? { maxTokens: input.maxTokens } : {}),
    config: ctx?.config,
  });

  let text = result.text.trim();
  let usage = result.usage;

  // 模型不数数：「篇幅上限」写在提示词里，实测仍会超（510 字 vs 上限 320）。
  // 超了就带「上一稿 N 字」重写一次；只重试一次，还超就先把结果交回去，让工作流末端的
  // verify-data（maxChars）去挡——不在函数里无限重试，也不替调用方隐瞒超限。
  const budget = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : null;
  if (budget !== null && Array.from(text).length > budget) {
    const overshoot = Array.from(text).length;
    const retry = await complete({
      system: SYSTEM,
      user: [...parts, '', `上一稿 ${overshoot} 字，超过上限 ${budget} 字。删到 ${budget} 字以内，只输出正文。`].join(String.fromCharCode(10)),
      ...(typeof input?.model === 'string' ? { model: input.model } : {}),
    ...(typeof input?.role === 'string' ? { role: input.role } : {}),
      ...(typeof input?.role === 'string' ? { role: input.role } : {}),
      ...(typeof input?.maxTokens === 'number' ? { maxTokens: input.maxTokens } : {}),
      config: ctx?.config,
    });
    text = retry.text.trim();
    usage = addUsage(usage, retry.usage);
    // 最终交出去的是重写那稿：模型与哈希不能再挂第一稿的
    return {
      text,
      chars: Array.from(text).length,
      model: retry.model,
      usage,
      promptSha256: retry.promptSha256,
      outputSha256: sha256(text),
    };
  }

  return {
    text,
    chars: Array.from(text).length,
    model: result.model,
    usage,
    promptSha256: result.promptSha256,
    outputSha256: sha256(text),
  };
}

// 两次调用的用量相加，不丢账
function addUsage(a, b) {
  const sum = { ...(a ?? {}) };
  for (const [key, value] of Object.entries(b ?? {})) {
    if (typeof value === 'number' && typeof sum[key] === 'number') sum[key] += value;
    else if (!(key in sum)) sum[key] = value;
  }
  return sum;
}

export const contract = {
  id: 'draft',
  boundary: 'transform',
  effect: 'net',
  reversible: true,
  writes: false,
  timeoutMs: 240_000,
  inputSchema: {
    type: 'object',
    required: ['materials'],
    additionalProperties: false,
    properties: {
      materials: { type: 'string', description: '已提炼好的材料，可多段' },
      skeleton: { type: 'string', description: '结构要求，例如「先结论、后依据、再边界」' },
      audience: { type: 'string', description: '给谁看' },
      maxChars: { type: 'number', minimum: 1, description: '篇幅上限（字）' },
      model: { type: 'string' },
      role: { type: 'string', enum: ['general', 'reasoning', 'coding', 'vision', 'long_context', 'extraction', 'judge'], description: '任务级角色：按 config 的 llm.roles 选模型；显式给 model 时 model 优先' },
      maxTokens: { type: 'integer', minimum: 1 },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['text', 'chars', 'model', 'usage'],
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
      chars: { type: 'number', minimum: 0 },
      model: { type: 'string' },
      usage: { type: 'object' },
      promptSha256: { type: 'string' },
      outputSha256: { type: 'string' },
    },
  },
  run,
};
