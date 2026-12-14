// 能力 json-get / json-set：有限、明确的 JSON 机械操作。
// 为什么不做通用 json-transform：输入协议会变得像一个小语言，调用方（模型）照样要猜。
// 两个动作各管一件事，schema 直白：
//   json-get：按 JSON Pointer（/a/b/0）或点路径（a.b.0）取一个字段；
//   json-set：按同样的路径 set / create / delete，操作类型必须显式写出来。
// 都不执行任何表达式，都不碰磁盘（boundary=transform，effect=pure）。

function parsePath(pathText) {
  const raw = String(pathText ?? '').trim();
  if (raw === '') return [];
  // JSON Pointer 形式：/a/b/~1c（~1 是 /，~0 是 ~）
  if (raw.startsWith('/')) {
    return raw.slice(1).split('/').map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~'));
  }
  return raw.split('.');
}

function readAt(root, segments) {
  let cursor = root;
  for (const [index, key] of segments.entries()) {
    if (cursor === null || cursor === undefined) return { found: false, at: segments.slice(0, index).join('.') || '(根)' };
    if (Array.isArray(cursor)) {
      if (!/^\d+$/.test(key)) return { found: false, reason: `第 ${index} 段 ${key} 不是数组下标` };
      const position = Number(key);
      if (position >= cursor.length) return { found: false, reason: `数组下标 ${position} 越界（长度 ${cursor.length}）` };
      cursor = cursor[position];
      continue;
    }
    if (typeof cursor !== 'object') return { found: false, reason: `第 ${index} 段 ${key} 处不是对象/数组` };
    if (!Object.hasOwn(cursor, key)) return { found: false, reason: `没有字段 ${key}` };
    cursor = cursor[key];
  }
  return { found: true, value: cursor };
}

/** 把字符串按 JSON 解析；解析不了就当普通字符串用（set 一个文本值时不必自己加引号）。 */
function coerce(value, asJson) {
  if (asJson !== true) return value;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

export async function runGet(input) {
  const text = input?.json;
  if (typeof text !== 'string') {
    const err = new Error('JSON_NO_INPUT:要给 json（JSON 文本）');
    err.retryable = false;
    throw err;
  }
  let root;
  try {
    root = JSON.parse(text);
  } catch (cause) {
    const err = new Error(`JSON_INVALID:${cause?.message ?? '解析失败'}`);
    err.retryable = false;
    throw err;
  }
  const segments = parsePath(input?.path);
  if (segments.length === 0) return { found: true, value: root, path: '' };
  const result = readAt(root, segments);
  if (!result.found) {
    const err = new Error(`JSON_PATH_MISSING:${input?.path}${result.reason ? `（${result.reason}）` : ''}`);
    err.retryable = false;
    throw err;
  }
  return { found: true, value: result.value, path: String(input.path) };
}

export async function runSet(input) {
  const text = input?.json;
  if (typeof text !== 'string') {
    const err = new Error('JSON_NO_INPUT:要给 json（JSON 文本）');
    err.retryable = false;
    throw err;
  }
  let root;
  try {
    root = JSON.parse(text);
  } catch (cause) {
    const err = new Error(`JSON_INVALID:${cause?.message ?? '解析失败'}`);
    err.retryable = false;
    throw err;
  }
  const op = input?.op;
  if (!['set', 'create', 'delete'].includes(op)) {
    const err = new Error('JSON_OP_INVALID:op 必须是 set / create / delete 之一（要改什么必须明说）');
    err.retryable = false;
    throw err;
  }
  const segments = parsePath(input?.path);
  if (segments.length === 0) {
    const err = new Error('JSON_PATH_REQUIRED:set/delete 必须给 path（不允许整棵树替换）');
    err.retryable = false;
    throw err;
  }

  // 定位父容器
  const parentSegments = segments.slice(0, -1);
  const lastKey = segments[segments.length - 1];
  let parent = root;
  if (parentSegments.length > 0) {
    const located = readAt(root, parentSegments);
    if (!located.found) {
      const err = new Error(`JSON_PATH_MISSING:${parentSegments.join('.')}${located.reason ? `（${located.reason}）` : ''}`);
      err.retryable = false;
      throw err;
    }
    parent = located.value;
  }
  if (parent === null || typeof parent !== 'object') {
    const err = new Error(`JSON_PARENT_NOT_CONTAINER:${parentSegments.join('.') || '(根)'} 不是对象或数组`);
    err.retryable = false;
    throw err;
  }

  const isArray = Array.isArray(parent);
  if (isArray && !/^\d+$/.test(lastKey)) {
    const err = new Error(`JSON_PATH_INVALID:父级是数组，最后一段必须是下标（现在是 ${lastKey}）`);
    err.retryable = false;
    throw err;
  }
  const key = isArray ? Number(lastKey) : lastKey;
  const exists = isArray ? Number.isInteger(key) && key < parent.length : Object.hasOwn(parent, key);

  if (isArray && Number.isInteger(key) && key > parent.length) {
    const err = new Error(`JSON_INDEX_OUT_OF_RANGE:下标 ${key} 超过数组长度 ${parent.length}（只允许追加到末尾）`);
    err.retryable = false;
    throw err;
  }

  if (op === 'delete') {
    if (!exists) {
      const err = new Error(`JSON_PATH_MISSING:${input?.path}（没有可删的字段）`);
      err.retryable = false;
      throw err;
    }
    if (isArray) parent.splice(key, 1);
    else delete parent[key];
    return { json: JSON.stringify(root), op, path: String(input.path), changed: true };
  }

  if (op === 'create' && exists) {
    const err = new Error(`JSON_PATH_EXISTS:${input?.path}（create 只用于新建；要改已有值用 set）`);
    err.retryable = false;
    throw err;
  }
  if (op === 'set' && !exists && input?.allowCreate !== true) {
    const err = new Error(`JSON_PATH_MISSING:${input?.path}（set 只改已有值；要新建用 create）`);
    err.retryable = false;
    throw err;
  }

  const value = coerce(input?.value, input?.valueJson === true);
  if (isArray) {
    if (key === parent.length) parent.push(value);
    else parent[key] = value;
  } else {
    parent[key] = value;
  }
  return { json: JSON.stringify(root), op, path: String(input.path), changed: true };
}

export const getContract = {
  id: 'json-get',
  boundary: 'transform',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['json', 'path'],
    additionalProperties: false,
    properties: {
      json: { type: 'string', description: 'JSON 文本' },
      path: { type: 'string', description: 'JSON Pointer（/a/b/0）或点路径（a.b.0）' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['found', 'path'],
    additionalProperties: false,
    properties: {
      found: { type: 'boolean' },
      value: {},
      path: { type: 'string' },
    },
  },
  run: runGet,
};

export const setContract = {
  id: 'json-set',
  boundary: 'transform',
  effect: 'pure',
  reversible: true,
  writes: false,
  inputSchema: {
    type: 'object',
    required: ['json', 'path', 'op'],
    additionalProperties: false,
    properties: {
      json: { type: 'string', description: 'JSON 文本' },
      path: { type: 'string', description: 'JSON Pointer 或点路径' },
      op: { type: 'string', enum: ['set', 'create', 'delete'], description: 'set 改已有值／create 新建／delete 删除' },
      value: { description: '新值（set / create 必给）' },
      valueJson: { type: 'boolean', description: 'true 时把 value 当 JSON 解析（这样能写对象、数组、数字、布尔）；默认按字面值' },
      allowCreate: { type: 'boolean', description: 'set 时目标不存在也允许新建（默认不允许，避免手滑写出新字段）' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['json', 'op', 'path', 'changed'],
    additionalProperties: false,
    properties: {
      json: { type: 'string' },
      op: { type: 'string', enum: ['set', 'create', 'delete'] },
      path: { type: 'string' },
      changed: { type: 'boolean' },
    },
  },
  run: runSet,
};
