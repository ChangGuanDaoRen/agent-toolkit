// 能力 verify-number：数值判——阈值、区间、误差范围。
// 实验数据验收的日常：一组测量值是否都在允许区间内、某个值是否偏离期望超过误差。
// boundary=verify（不许写）、effect=pure。判据至少给一项，否则只校验「是不是数字」。
function asNumbers(input) {
  if (Array.isArray(input?.values)) return input.values.map((item, index) => ({ index, value: item }));
  if (input && input.value !== undefined) return [{ index: 0, value: input.value }];
  return [];
}

export async function run(input) {
  const items = asNumbers(input);
  if (items.length === 0) throw new Error('VERIFY_NUMBER_EMPTY:至少给 value 或 values');

  const min = Number.isFinite(input?.min) ? Number(input.min) : null;
  const max = Number.isFinite(input?.max) ? Number(input.max) : null;
  const expected = Number.isFinite(input?.expected) ? Number(input.expected) : null;
  const tolerance = Number.isFinite(input?.tolerance) ? Math.abs(Number(input.tolerance)) : null;
  const unit = typeof input?.unit === 'string' ? input.unit : '';
  if (expected !== null && tolerance === null) {
    throw new Error('VERIFY_NUMBER_TOLERANCE:给了 expected 就必须给 tolerance');
  }

  const failures = [];
  let ok = 0;
  for (const item of items) {
    if (typeof item.value !== 'number' || !Number.isFinite(item.value)) {
      failures.push({ index: item.index, value: String(item.value), reason: '不是有限数字' });
      continue;
    }
    let pass = true;
    if (min !== null && item.value < min) { pass = false; failures.push({ index: item.index, value: item.value, reason: `小于最小值 ${min}${unit}` }); }
    if (max !== null && item.value > max) { pass = false; failures.push({ index: item.index, value: item.value, reason: `大于最大值 ${max}${unit}` }); }
    if (expected !== null && tolerance !== null && Math.abs(item.value - expected) > tolerance) {
      pass = false;
      failures.push({ index: item.index, value: item.value, reason: `偏离 ${expected}${unit} 超过 ${tolerance}${unit}` });
    }
    if (pass) ok += 1;
  }

  return {
    pass: failures.length === 0,
    checked: items.length,
    passed: ok,
    failures,
    range: {
      min: min === null ? null : min,
      max: max === null ? null : max,
      expected,
      tolerance,
      unit,
    },
  };
}

export const contract = {
  id: 'verify-number',
  boundary: 'verify',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      value: { type: 'number', description: '单个值；与 values 二选一' },
      values: { type: 'array', items: { type: 'number' }, description: '一组值' },
      min: { type: 'number', description: '允许的最小值' },
      max: { type: 'number', description: '允许的最大值' },
      expected: { type: 'number', description: '期望值；与 tolerance 一起用' },
      tolerance: { type: 'number', description: '允许误差（正数）' },
      unit: { type: 'string', description: '单位，只用在失败原因里' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['pass', 'checked', 'passed', 'failures', 'range'],
    additionalProperties: false,
    properties: {
      pass: { type: 'boolean' },
      checked: { type: 'number', minimum: 0 },
      passed: { type: 'number', minimum: 0 },
      failures: { type: 'array' },
      range: { type: 'object' },
    },
  },
  run,
};
