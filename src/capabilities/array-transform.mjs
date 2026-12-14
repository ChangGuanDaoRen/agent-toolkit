// 能力 array-transform：结构化数组的机械加工（过滤、排序、去重、取字段）。
// 为什么不是用模型做：这些是确定的机械操作，让模型去做既贵又不稳定。
// 为什么不是一个「filter(x => ...)」的通用接口：那等于引入任意代码执行。
// 这里的操作符是白名单枚举，字段路径是点路径，比较值来自参数——没有 eval，没有函数表达式。
//
// boundary=transform、effect=pure，不碰磁盘。数组来源一般是 csv-parse 的 rows 或 json-get 的 value。

const OPERATORS = new Set(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains', 'startsWith', 'endsWith', 'in', 'exists', 'empty']);

function pickPath(item, dotted) {
  if (dotted === '' || dotted === undefined) return item;
  let cursor = item;
  for (const segment of String(dotted).split('.')) {
    if (cursor === null || cursor === undefined) return undefined;
    const match = /^([^[\]]*)((?:\[\d+\])*)$/.exec(segment);
    if (!match) return undefined;
    if (match[1] !== '') cursor = cursor[match[1]];
    for (const indexText of (match[2].match(/\[\d+\]/g) ?? [])) cursor = cursor?.[Number(indexText.slice(1, -1))];
  }
  return cursor;
}

function compare(a, b, operator) {
  switch (operator) {
    case 'eq': return a === b || String(a) === String(b);
    case 'ne': return !(a === b || String(a) === String(b));
    case 'gt': return Number(a) > Number(b);
    case 'gte': return Number(a) >= Number(b);
    case 'lt': return Number(a) < Number(b);
    case 'lte': return Number(a) <= Number(b);
    case 'contains': return String(a ?? '').includes(String(b ?? ''));
    case 'startsWith': return String(a ?? '').startsWith(String(b ?? ''));
    case 'endsWith': return String(a ?? '').endsWith(String(b ?? ''));
    case 'in': return Array.isArray(b) && b.some((item) => item === a || String(item) === String(a));
    case 'exists': return a !== undefined && a !== null;
    case 'empty': return a === undefined || a === null || a === '';
    default: return false;
  }
}

const CONDITION_KEYS = new Set(['field', 'op', 'value', 'all', 'any']);

function assertCondition(condition, at) {
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)) {
    throw new Error(`ARRAY_BAD_CONDITION:${at} 必须是 {field, op, value} 或 {all:[...]} / {any:[...]}`);
  }
  // 多余键一律拒：以前 {op:'gt', fn:'x=>x'} 能过，fn 被静默忽略——看着像「传了表达式」，
  // 实际没执行也没报错，最容易被误认为按函数过滤过。
  for (const key of Object.keys(condition)) {
    if (!CONDITION_KEYS.has(key)) {
      throw new Error(`ARRAY_BAD_CONDITION:${at}.${key} 不是允许的键（只能 field / op / value / all / any）`);
    }
  }
  if (Array.isArray(condition.all) || Array.isArray(condition.any)) {
    for (const child of [...(condition.all ?? []), ...(condition.any ?? [])]) assertCondition(child, at);
    return;
  }
  if (!OPERATORS.has(condition.op)) {
    throw new Error(`ARRAY_BAD_OPERATOR:${at}.op=${condition.op}（允许：${[...OPERATORS].join('、')}）`);
  }
}

function matches(item, condition) {
  if (Array.isArray(condition.all)) return condition.all.every((child) => matches(item, child));
  if (Array.isArray(condition.any)) return condition.any.some((child) => matches(item, child));
  return compare(pickPath(item, condition.field), condition.value, condition.op);
}

export async function run(input) {
  const rows = input?.rows;
  if (!Array.isArray(rows)) {
    const err = new Error('ARRAY_NO_ROWS:要给 rows（数组）');
    err.retryable = false;
    throw err;
  }
  let result = [...rows];
  const applied = [];

  // 过滤：condition 可以是单个 {field,op,value}，也可以是 {all:[...]} / {any:[...]}
  if (input?.filter !== undefined && input.filter !== null) {
    assertCondition(input.filter, 'filter');
    result = result.filter((item) => matches(item, input.filter));
    applied.push({ op: 'filter', rows: result.length });
  }

  // 去重：按 field（不给就按整条序列化）保留第一次出现
  if (input?.dedupe !== undefined && input.dedupe !== null) {
    const field = typeof input.dedupe === 'string' ? input.dedupe : (input.dedupe?.field ?? '');
    const seen = new Set();
    const kept = [];
    for (const item of result) {
      const key = field === '' ? JSON.stringify(item) : JSON.stringify(pickPath(item, field));
      if (seen.has(key)) continue;
      seen.add(key);
      kept.push(item);
    }
    applied.push({ op: 'dedupe', removed: result.length - kept.length });
    result = kept;
  }

  // 排序：稳定排序（同值保持原顺序）；数字按数值、其余按字符串
  if (input?.sort !== undefined && input.sort !== null) {
    const spec = typeof input.sort === 'string' ? { field: input.sort } : input.sort;
    const field = spec?.field ?? '';
    const order = spec?.order === 'desc' ? -1 : 1;
    result = result
      .map((item, index) => ({ item, index }))
      .sort((a, b) => {
        const left = pickPath(a.item, field);
        const right = pickPath(b.item, field);
        let delta = 0;
        const leftNumber = typeof left === 'number' || (typeof left === 'string' && left.trim() !== '' && !Number.isNaN(Number(left)));
        const rightNumber = typeof right === 'number' || (typeof right === 'string' && right.trim() !== '' && !Number.isNaN(Number(right)));
        if (leftNumber && rightNumber) delta = Number(left) - Number(right);
        else delta = String(left ?? '').localeCompare(String(right ?? ''), 'zh-CN');
        if (delta === 0) return a.index - b.index;
        return delta * order;
      })
      .map((entry) => entry.item);
    applied.push({ op: 'sort', field, order: order === 1 ? 'asc' : 'desc' });
  }

  // 取字段：fields 给出时把每条记录投影成只剩这些字段（对象数组）
  if (Array.isArray(input?.select)) {
    const fields = input.select.map(String);
    if (result.length > 0 && result[0] !== null && typeof result[0] === 'object' && !Array.isArray(result[0])) {
      result = result.map((item) => {
        const out = {};
        for (const field of fields) out[field] = pickPath(item, field);
        return out;
      });
      applied.push({ op: 'select', fields });
    } else {
      applied.push({ op: 'select', skipped: '不是对象数组' });
    }
  }

  // 截断：limit 是显式请求，不是隐式上限
  if (Number.isInteger(input?.limit) && input.limit >= 0) {
    const trimmed = result.slice(0, input.limit);
    applied.push({ op: 'limit', removed: result.length - trimmed.length });
    result = trimmed;
  }

  return { rows: result, count: result.length, applied };
}

export const contract = {
  id: 'array-transform',
  boundary: 'transform',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['rows'],
    additionalProperties: false,
    properties: {
      rows: { type: 'array', description: '要加工的数组（常见来源：csv-parse 的 rows、json-get 的 value）' },
      filter: {
        description: '过滤条件：{field, op, value}，或 {all:[条件...]} / {any:[条件...]}。op 见说明',
      },
      dedupe: {
        description: '去重：给字段名（按该字段去重），或 {field}；不给字段按整条去重',
      },
      sort: {
        description: '排序：给字段名，或 {field, order:"asc"|"desc"}；稳定排序',
      },
      select: { type: 'array', items: { type: 'string' }, description: '只保留这些字段（对象数组）' },
      limit: { type: 'integer', minimum: 0, description: '只取前 N 条（显式请求）' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['rows', 'count', 'applied'],
    additionalProperties: false,
    properties: {
      rows: { type: 'array' },
      count: { type: 'number', minimum: 0 },
      applied: { type: 'array' },
    },
  },
  run,
};
