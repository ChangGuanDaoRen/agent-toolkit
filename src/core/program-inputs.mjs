// 一道工作流要人给哪些输入：从步骤里的 `$input.<名字>` 反推，不另设声明文件。
// 为什么从步骤反推：工作流是临时搭配（见 README「工作流不是资产」），多写一份 inputs
// 声明就多一处会和实际引用对不上的地方；引用写错时 runner 会在 run 前就拒绝，
// 所以「步骤里出现的 $input.x」就是这道工作流真实要的东西。
//
// 只认三种形态：
//   $input.from          扁平字段，表单一行就能填
//   $input.limit.total   嵌套字段，表单填不了，前端退回 JSON 模式
//   $item、$index        map 步骤的循环变量，不是程序输入，不算
//
// 还能顺带带上字段说明与必填：只在「整值透传」时才算得准——
// 步骤写 {path: "$input.from"}，值就是 $input.from 本身，这一项的含义就是能力的 path，
// 于是去 read-file 的 inputSchema 里查 path 的说明与必填；
// 写 {vars: {material: "$input.textbook"}} 这种塞在容器里的间接引用，含义是容器给的，
// 宁可不给说明，也不拿 vars 的说明安到 textbook 头上。

const TOP_REF = /^\$input\.([^.]+)/;
// 名字像数字的字段按数字填：verify-data、fill-template 的期望值写错类型会直接失败，
// 让人在表单里输 "6" 再靠前端转类型，比让他记 JSON 轻松。
// 只认「本身就是这些词」或 max、min 开头或驼峰、下划线接尾（maxPoints、min_chars）；
// 早年写的是 /n$/，结果 skeleton、session 这类词全被当成数字，表单里没法输。
const NUMERIC_WORDS = ['max', 'min', 'limit', 'count', 'num', 'chars', 'points', 'seconds', 'width', 'height', 'size', 'bytes', 'lines', 'days', 'ms', 'timeout', 'duration'];
const CONTRACT_TYPES = new Set(['string', 'number', 'boolean', 'array', 'object']);

function looksNumeric(key) {
  const text = String(key);
  const lower = text.toLowerCase();
  if (NUMERIC_WORDS.includes(lower)) return true;
  if (/^(max|min)/.test(lower)) return true;
  for (const word of NUMERIC_WORDS) {
    if (!lower.endsWith(word)) continue;
    const at = text.length - word.length;
    if (/[A-Z]/.test(text[at] ?? '') || /[_\-]/.test(text[at - 1] ?? '')) return true;
  }
  return false;
}

/**
 * 收集程序输入（含说明与必填）。
 * lookup(capabilityId, fieldName) → { type, description, required } | null，可选。
 * 返回 [{ key, nested, meta }]，按首次出现的顺序，与人在文件里读到的顺序一致。
 */
export function collectInputs(steps = [], lookup) {
  const found = new Map();
  const add = (key, nested, meta) => {
    const record = found.get(key) ?? { key, nested: false, meta: null };
    record.nested = record.nested || nested;
    if (!record.meta && meta) record.meta = meta;
    found.set(key, record);
  };

  const walkValue = (value, field) => {
    if (typeof value === 'string') {
      const match = TOP_REF.exec(value);
      if (!match) return;
      // `$input.limit.total` 是嵌套字段：点后面还有东西，表单一行表达不了
      const nested = value[`$input.${match[1]}`.length] === '.';
      add(match[1], nested, null);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walkValue(item, null);
      return;
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) walkValue(item, null);
    }
  };

  for (const step of steps) {
    // 步骤级 map 也是程序输入（map: "$input.items"），漏掉它前端就会显示「不用输入」
    const capability = step?.capability;
    const lookupHere = typeof lookup === 'function'
      ? (field) => lookup(capability, field)
      : null;
    for (const [field, value] of Object.entries(step?.input ?? {})) {
      if (typeof value === 'string') {
        const match = TOP_REF.exec(value);
        if (match) {
          const nested = value[`$input.${match[1]}`.length] === '.';
          // 整值透传（没有 .子字段）：这个输入的含义就是这一步的这个参数
          const exact = value === `$input.${match[1]}`;
          add(match[1], nested, exact && field && lookupHere ? lookupHere(field) : null);
          continue;
        }
      }
      walkValue(value, null);
    }
    if (step?.map !== undefined) {
      const mapRef = typeof step.map === 'string' ? step.map : step.map?.over;
      const match = typeof mapRef === 'string' ? TOP_REF.exec(mapRef) : null;
      if (match && mapRef === `$input.${match[1]}`) {
        add(match[1], false, { type: 'array', description: 'map 的元素来源（数组）', required: true });
      } else {
        walkValue(step.map, null);
      }
    }
  }
  return [...found.values()];
}

/** 只要键与嵌套标记的老视图（测试与其他调用方用）。 */
export function collectInputKeys(steps = [], lookup) {
  return collectInputs(steps, lookup).map((item) => ({ key: item.key, nested: item.nested }));
}

/** 猜一个字段该用什么控件或类型：上次跑过的真实类型最可信，其次看名字。 */
export function guessType(key, lastInput = {}) {
  const value = lastInput?.[key];
  if (Array.isArray(value)) return 'array';
  if (value && typeof value === 'object') return 'object';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') return 'string';
  return looksNumeric(key) ? 'number' : 'string';
}

/**
 * 给前端的一份输入说明：
 *   [{ key, nested, type, value, description, required, from }]
 * value 来自最近一次运行的同名输入，用来「沿用上次」和判断类型；
 * from 是「这份说明来自哪个能力的哪个参数」，便于人回去查。
 */
export function describeInputs(steps = [], lastInput = {}, lookup) {
  return collectInputs(steps, lookup).map((item) => {
    const meta = item.meta ?? null;
    const type = meta && CONTRACT_TYPES.has(meta.type) ? meta.type : (item.nested ? 'object' : guessType(item.key, lastInput));
    return {
      key: item.key,
      nested: item.nested,
      type,
      value: lastInput?.[item.key],
      description: typeof meta?.description === 'string' ? meta.description : '',
      required: meta?.required === true,
    };
  });
}
