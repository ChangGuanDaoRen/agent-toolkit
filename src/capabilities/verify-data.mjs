// 函数「校验」：拿已经读进来的数据做机械判定，不碰磁盘。
// 这是「判」里不需要模型的那一半：数据 + 期望 → 裁决。
// 以前 verify-file 先读文件再判，等于把「取」和「判」缝成一步；现在读文件交给 read-file，
// 这里只认数据（bytes / sha256 / text），换什么来源都能用。
import crypto from 'node:crypto';

const SHA = /^[a-f0-9]{64}$/i;

function sha256Of(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// 给了 base64 时顺手试一次 UTF-8：最常见的一步是「read-file → 验大小 + 验关键词」，
// 以前这种写法被 VERIFY_NEEDS_TEXT 挡下，逼调用方多接一个 decode-text 步。
// 解不出来（真的是二进制）就返回 null，交给下面的检查报错。
function utf8Of(base64) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(base64, 'base64'));
  } catch {
    return null;
  }
}

export async function run(input) {
  const text = typeof input?.text === 'string' ? input.text : null;
  const base64 = typeof input?.base64 === 'string' ? input.base64 : null;
  const bytes = Number.isFinite(input?.bytes) ? Number(input.bytes) : (base64 === null ? null : Buffer.from(base64, 'base64').length);
  const sha256 = typeof input?.sha256 === 'string' ? input.sha256.toLowerCase() : null;
  const expect = input?.expect ?? {};
  // 用于 contains / equals / matches 的文本：显式给的 text 优先，否则试指 base64
  const content = text ?? (base64 === null ? null : utf8Of(base64));

  if (text === null && base64 === null) throw new Error('VERIFY_NO_DATA');

  const checks = [];
  const add = (name, ok, actual, expected) => checks.push({ name, ok, actual, expected });

  if (Number.isFinite(expect.minBytes)) add('minBytes', bytes !== null && bytes >= expect.minBytes, bytes, `>=${expect.minBytes}`);
  if (Number.isFinite(expect.maxBytes)) add('maxBytes', bytes !== null && bytes <= expect.maxBytes, bytes, `<=${expect.maxBytes}`);

  // 字符数（写作类工作流的常用判据）：中文一字不等于一字节，所以字节限额代替不了字数。
  // 用 Array.from 数码点，一个 emoji / 代理对算一个字。
  if (Number.isFinite(expect.minChars) || Number.isFinite(expect.maxChars)) {
    if (content === null) throw new Error('VERIFY_NEEDS_TEXT:minChars/maxChars 需要文本（给 text，或给能按 UTF-8 解码的 base64）');
    const chars = Array.from(content).length;
    if (Number.isFinite(expect.minChars)) add('minChars', chars >= expect.minChars, chars, `>=${expect.minChars}`);
    if (Number.isFinite(expect.maxChars)) add('maxChars', chars <= expect.maxChars, chars, `<=${expect.maxChars}`);
  }

  if (typeof expect.sha256 === 'string') {
    const expected = expect.sha256.toLowerCase();
    if (!SHA.test(expected)) throw new Error(`VERIFY_BAD_SHA:${expect.sha256}`);
    let actual = sha256;
    if (actual === null && text !== null) actual = sha256Of(text);
    if (actual === null && base64 !== null) actual = sha256Of(Buffer.from(base64, 'base64'));
    add('sha256', actual === expected, actual, expected);
  }

  if (typeof expect.contains === 'string') {
    if (content === null) throw new Error('VERIFY_NEEDS_TEXT:contains 需要文本（给 text，或给能按 UTF-8 解码的 base64）');
    add('contains', content.includes(expect.contains), content.length, expect.contains);
  }
  if (typeof expect.notContains === 'string') {
    if (content === null) throw new Error('VERIFY_NEEDS_TEXT:notContains 需要文本');
    add('notContains', !content.includes(expect.notContains), content.includes(expect.notContains), false);
  }
  if (typeof expect.equals === 'string') {
    if (content === null) throw new Error('VERIFY_NEEDS_TEXT:equals 需要文本');
    add('equals', content === expect.equals, content.length, expect.equals.length);
  }
  if (typeof expect.matches === 'string') {
    if (content === null) throw new Error('VERIFY_NEEDS_TEXT:matches 需要文本');
    let matched = false;
    try {
      matched = new RegExp(expect.matches).test(content);
    } catch (cause) {
      throw new Error(`VERIFY_BAD_PATTERN:${expect.matches}`);
    }
    add('matches', matched, matched, expect.matches);
  }

  // 写作验收常用「必须包含 X、Y」「一个都不许出现 Z、W」，一条一条写会多出很多步骤。
  if (Array.isArray(expect.containsAll) && expect.containsAll.length > 0) {
    if (content === null) throw new Error('VERIFY_NEEDS_TEXT:containsAll 需要文本');
    const missing = expect.containsAll.filter((item) => typeof item !== 'string' || !content.includes(item));
    add('containsAll', missing.length === 0, missing.length === 0 ? '全部命中' : `缺：${missing.join('、')}`, expect.containsAll);
  }
  if (Array.isArray(expect.notContainsAny) && expect.notContainsAny.length > 0) {
    if (content === null) throw new Error('VERIFY_NEEDS_TEXT:notContainsAny 需要文本');
    const hit = expect.notContainsAny.filter((item) => typeof item === 'string' && content.includes(item));
    add('notContainsAny', hit.length === 0, hit.length === 0 ? '一个都没有' : `出现了：${hit.join('、')}`, expect.notContainsAny);
  }

  // 结构化抽取的验收：能不能解析、条数对不对、每项字段齐不齐、某字段有没有重复。
  // 以前只能写个「以 [ 开头」的正则，漏项/错字段一律看不出（见 temp/probe-structured-before.mjs）。
  if (expect.json === true || Number.isFinite(expect.jsonLength) || Array.isArray(expect.jsonRequired) || typeof expect.jsonUnique === 'string') {
    if (content === null) throw new Error('VERIFY_NEEDS_TEXT:json 检查需要文本');
    let parsed;
    let parseError = null;
    try {
      parsed = JSON.parse(content);
    } catch (cause) {
      parseError = cause;
    }
    add('json', parseError === null, parseError === null ? '合法 JSON' : `解析失败：${parseError.message}`, '合法 JSON');
    if (parseError === null) {
      if (Number.isFinite(expect.jsonLength)) {
        const len = Array.isArray(parsed)
          ? parsed.length
          : (parsed && typeof parsed === 'object' ? Object.keys(parsed).length : null);
        add('jsonLength', len === expect.jsonLength, len, expect.jsonLength);
      }
      if (Array.isArray(expect.jsonRequired)) {
        const items = Array.isArray(parsed) ? parsed : [parsed];
        const missing = [];
        items.forEach((item, index) => {
          for (const key of expect.jsonRequired) {
            if (!item || typeof item !== 'object' || Array.isArray(item) || !(key in item)) missing.push(`[${index}].${key}`);
          }
        });
        add('jsonRequired', missing.length === 0, missing.length === 0 ? '全部齐全' : `缺 ${missing.slice(0, 6).join('、')}`, expect.jsonRequired);
      }
      if (typeof expect.jsonUnique === 'string') {
        const items = Array.isArray(parsed) ? parsed : [];
        const seen = new Set();
        const dup = [];
        for (const item of items) {
          const value = item && typeof item === 'object' ? item[expect.jsonUnique] : undefined;
          const key = JSON.stringify(value);
          if (seen.has(key)) dup.push(value);
          else seen.add(key);
        }
        add('jsonUnique', dup.length === 0, dup.length === 0 ? '无重复' : `重复：${dup.slice(0, 6).join('、')}`, expect.jsonUnique);
      }
    }
  }

  if (checks.length === 0) throw new Error('VERIFY_NO_EXPECTATION:expect 里没有任何要检查的项');

  const failed = checks.filter((check) => !check.ok);
  if (failed.length > 0) {
    const err = new Error(`VERIFY_FAILED:${failed.map((check) => check.name).join(',')}`);
    err.retryable = false;
    err.details = { checks };
    throw err;
  }

  return { ok: true, checks };
}

export const contract = {
  id: 'verify-data',
  boundary: 'verify',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['expect'],
    additionalProperties: false,
    properties: {
      text: { type: 'string', description: '要判的文本（来自 decode-text）' },
      base64: { type: 'string', description: '要判的字节（来自 read-file）' },
      bytes: { type: 'number', minimum: 0, description: '已知字节数' },
      sha256: { type: 'string', description: '已知哈希' },
      expect: {
        type: 'object',
        description: '期望：minBytes、maxBytes、minChars、maxChars、sha256、contains、notContains、containsAll、notContainsAny、json、jsonLength、jsonRequired、jsonUnique、equals、matches',
        properties: {
          minBytes: { type: 'number', minimum: 0 },
          maxBytes: { type: 'number', minimum: 0 },
          minChars: { type: 'number', minimum: 0 },
          maxChars: { type: 'number', minimum: 0 },
          sha256: { type: 'string' },
          contains: { type: 'string' },
          notContains: { type: 'string' },
          containsAll: { type: 'array', items: { type: 'string' }, description: '全部命中才算过' },
          notContainsAny: { type: 'array', items: { type: 'string' }, description: '一个都不许出现' },
          json: { type: 'boolean', description: 'true 时要求是合法 JSON' },
          jsonLength: { type: 'number', minimum: 0, description: '数组条数（对象时按顶层键数算）' },
          jsonRequired: { type: 'array', items: { type: 'string' }, description: '数组每项都必须有的字段' },
          jsonUnique: { type: 'string', description: '数组里这个字段不许重复' },
          equals: { type: 'string' },
          matches: { type: 'string' },
        },
      },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['ok', 'checks'],
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      checks: {
        type: 'array',
        items: {
          type: 'object',
          required: ['name', 'ok', 'actual'],
          additionalProperties: true,
          properties: {
            name: { type: 'string' },
            ok: { type: 'boolean' },
            actual: {},
            expected: {},
          },
        },
      },
    },
  },
  run,
};
