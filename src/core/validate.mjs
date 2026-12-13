// 手写 schema 校验：只支持本工程用得到的几种关键字，不做通用 JSON Schema。
// 失败一律抛 SCHEMA_INVALID:<字段路径>:<原因>，路径用 $ 开头（$.path、$.list[0]）。
// 支持的：type(object/string/number/integer/boolean/array/null，或它们的数组表示多选一)、required、properties、
//         items、enum、minimum、maximum、minItems、maxItems、additionalProperties:false

const TYPE_TESTS = {
  object: (value) => typeof value === 'object' && value !== null && !Array.isArray(value),
  array: (value) => Array.isArray(value),
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  integer: (value) => Number.isInteger(value),
  boolean: (value) => typeof value === 'boolean',
  null: (value) => value === null,
};

function boom(at, reason) {
  throw new Error(`SCHEMA_INVALID:${at}:${reason}`);
}

function check(value, schema, at) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    boom(at, 'schema 不是对象');
  }

  if (schema.type !== undefined) {
    // type 允许写成数组表示「多选一」：[number, null] 这种，用来表达「可能有也可能没有」
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (types.length === 0) boom(at, 'type 数组不能为空');
    const tests = types.map((type) => {
      const test = TYPE_TESTS[type];
      if (!test) boom(at, `不支持的 type ${type}`);
      return test;
    });
    if (!tests.some((test) => test(value))) boom(at, `类型应为 ${types.join('、')}`);
  }

  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum)) boom(at, 'enum 必须是数组');
    if (!schema.enum.some((item) => Object.is(item, value))) {
      boom(at, `取值必须在 ${JSON.stringify(schema.enum)} 之内`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) boom(at, `小于最小值 ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) boom(at, `大于最大值 ${schema.maximum}`);
  }

  if (Array.isArray(value)) {
    if (schema.items !== undefined) {
      value.forEach((item, index) => check(item, schema.items, `${at}[${index}]`));
    }
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      boom(at, `元素个数少于 ${schema.minItems}`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      boom(at, `元素个数多于 ${schema.maxItems}`);
    }
  }

  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) boom(at, 'required 必须是数组');
    if (!TYPE_TESTS.object(value)) boom(at, 'required 只能用于 object');
    for (const key of schema.required) {
      // 用自有属性判断：`in` 会把 constructor、toString、__proto__ 这些原型链上的名字
      // 当成「已提供」，攻击者不用真给字段就能绕过必填。
      if (!Object.hasOwn(value, key)) boom(`${at}.${key}`, '必填字段缺失');
    }
  }

  if (schema.properties !== undefined || schema.additionalProperties === false) {
    if (!TYPE_TESTS.object(value)) boom(at, 'properties 只能用于 object');
    const properties = schema.properties ?? {};

    for (const [key, subSchema] of Object.entries(properties)) {
      if (key in value) check(value[key], subSchema, `${at}.${key}`);
    }

    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) boom(`${at}.${key}`, '多余字段');
      }
    }
  }
}

/** 校验通过原样返回 value，不通过抛 SCHEMA_INVALID。 */
export function validate(value, schema) {
  check(value, schema, '$');
  return value;
}
