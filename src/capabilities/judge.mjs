// 函数「验收」：按验收清单判定一份成品过没过。
// 系统提示词写在函数里，固定成 JSON 形状；调用方只能给清单与成品。
// boundary=verify（不许写）、effect=net、可重试（判两次不会改变世界）。
import { complete } from '../core/llm-client.mjs';

const SYSTEM = `你是检查器。输入里给你一份成品和一份验收清单（可能还给你参考材料），你的任务是逐条判断它过没过，并给出理由。

判定要求：
1. 逐条对应清单，条数与顺序与清单一致，不许合并、不许漏项。
2. 只依据输入里的成品与清单；成品没写到的，一律判不通过，理由写「未提及」。
   给了参考材料时，「是否来自参考材料 / 与参考材料一致」这类条目以参考材料为准：
   成品里出现参考材料没有的事实、数字、术语，算编造。
3. 理由只写依据（引原文或指出缺失），不写建议、不写改写方案。
4. 有一条不通过，ok 就为 false；score 按通过条数占比折算（0-100 的整数）。

禁止：
- 不许自己加清单以外的检查项。
- 不许放宽标准（「基本符合」等于不通过）。
- 不许在 JSON 之外输出任何文字。`;

const SCHEMA = {
  type: 'object',
  required: ['ok', 'score', 'checks'],
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    score: { type: 'number', minimum: 0, maximum: 100 },
    checks: {
      type: 'array',
      items: {
        type: 'object',
        required: ['item', 'pass', 'reason'],
        additionalProperties: false,
        properties: {
          item: { type: 'string' },
          pass: { type: 'boolean' },
          reason: { type: 'string' },
        },
      },
    },
  },
};

export async function run(input, ctx) {
  const subject = input?.subject;
  const rubric = input?.rubric;
  const reference = typeof input?.reference === 'string' && input.reference.trim() !== '' ? input.reference : null;

  if (typeof subject !== 'string' || subject.trim() === '') throw new Error('JUDGE_NO_SUBJECT');
  if (!Array.isArray(rubric) || rubric.length === 0) throw new Error('JUDGE_NO_RUBRIC');
  if (rubric.some((item) => typeof item !== 'string' || item.trim() === '')) throw new Error('JUDGE_BAD_RUBRIC');

  const numbered = rubric.map((item, index) => `${index + 1}. ${item}`).join(String.fromCharCode(10));
  const user = [
    '验收清单（逐条判，顺序与条数必须一致）：',
    numbered,
    '',
    ...(reference === null
      ? []
      : [
          '参考材料（判「是否来自原文 / 与原文一致」时以它为准）：',
          '```',
          reference.slice(0, 80_000),
          '```',
          '',
        ]),
    '成品原文：',
    '```',
    subject.slice(0, 60_000),
    '```',
  ].join(String.fromCharCode(10));

  const result = await complete({
    system: SYSTEM,
    user,
    schema: SCHEMA,
    ...(typeof input?.model === 'string' ? { model: input.model } : {}),
    ...(typeof input?.role === 'string' ? { role: input.role } : {}),
    ...(typeof input?.maxTokens === 'number' ? { maxTokens: input.maxTokens } : {}),
    config: ctx?.config,
  });

  const checks = result.json.checks;
  if (!Array.isArray(checks) || checks.length !== rubric.length) {
    const err = new Error(`JUDGE_SHAPE:条数不符 ${checks.length}≠${rubric.length}`);
    err.retryable = false;
    throw err;
  }
  // 逐条对齐清单：只数条数不够——模型可能把两条合并、换顺序、或改写成自己的话，
  // 那样「第 3 条没过」就对不上用户写的第 3 条。这里要求 item 与清单原文一致。
  for (let index = 0; index < rubric.length; index += 1) {
    const got = String(checks[index]?.item ?? '').trim();
    const want = String(rubric[index] ?? '').trim();
    if (got !== want) {
      const err = new Error(`JUDGE_SHAPE:第 ${index + 1} 条与验收清单不一致（期望「${want.slice(0, 30)}」，收到「${got.slice(0, 30)}」）`);
      err.retryable = false;
      throw err;
    }
  }

  // ok 与 score 由程序按逐条结果重算，不信模型自报的分数
  const passed = checks.filter((check) => check.pass === true).length;
  const ok = passed === checks.length;
  const score = Math.round((passed / checks.length) * 100);
  const failed = checks.filter((check) => check.pass !== true);
  if (failed.length > 0) {
    const err = new Error(`JUDGE_REJECTED:${failed.map((check) => String(check.item ?? '').slice(0, 20)).join(';')}`);
    err.retryable = false;
    // 只把没过的那几条带回去，再给个总数：全量 checks 会连着每条理由把上下文重填一遍。
    err.details = {
      ok: false,
      score,
      total: checks.length,
      passed,
      failed: failed.map((check) => ({
        item: String(check.item ?? ''),
        reason: String(check.reason ?? '').slice(0, 200),
      })),
    };
    throw err;
  }

  return {
    ok,
    score,
    checks: checks.map((check) => ({
      item: check.item,
      pass: check.pass,
      reason: String(check.reason ?? '').slice(0, 200),
    })),
    model: result.model,
    usage: result.usage,
    promptSha256: result.promptSha256,
  };
}

export const contract = {
  id: 'judge',
  boundary: 'verify',
  effect: 'net',
  reversible: true,
  writes: false,
  timeoutMs: 180_000,
  inputSchema: {
    type: 'object',
    required: ['subject', 'rubric'],
    additionalProperties: false,
    properties: {
      subject: { type: 'string', description: '要判的成品正文' },
      rubric: { type: 'array', items: { type: 'string' }, description: '验收清单，一条一句' },
      reference: { type: 'string', description: '参考材料（可选）：给了就要求对照它判，而不是凭成品自身猜' },
      model: { type: 'string' },
      role: { type: 'string', enum: ['general', 'reasoning', 'coding', 'vision', 'long_context', 'extraction', 'judge'], description: '任务级角色：按 config 的 llm.roles 选模型；显式给 model 时 model 优先' },
      maxTokens: { type: 'integer', minimum: 1 },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['ok', 'score', 'checks', 'model', 'usage'],
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      score: { type: 'number', minimum: 0, maximum: 100 },
      checks: {
        type: 'array',
        items: {
          type: 'object',
          required: ['item', 'pass', 'reason'],
          additionalProperties: false,
          properties: {
            item: { type: 'string' },
            pass: { type: 'boolean' },
            reason: { type: 'string' },
          },
        },
      },
      model: { type: 'string' },
      usage: { type: 'object' },
      promptSha256: { type: 'string' },
    },
  },
  run,
};
