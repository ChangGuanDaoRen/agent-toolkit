// 环境变量：新前缀 AGENT_TOOLKIT_ 为主，旧前缀 MY_WORKSHOP_ 作为兼容别名。
// 优先级固定：新名非空 → 新名；否则旧名非空 → 旧名；否则默认值。
// 两个都设置时新名赢（不出现两种值读取不确定）。
export const ENV_PREFIX = 'AGENT_TOOLKIT_';
export const LEGACY_PREFIX = 'MY_WORKSHOP_';

/** 返回 { value, source }；source: 'agent-toolkit' | 'legacy' | 'none' */
export function readEnv(name) {
  const next = process.env[ENV_PREFIX + name];
  if (next !== undefined && next !== '') return { value: next, source: 'agent-toolkit' };
  const prev = process.env[LEGACY_PREFIX + name];
  if (prev !== undefined && prev !== '') return { value: prev, source: 'legacy' };
  return { value: undefined, source: 'none' };
}

export function getEnv(name) {
  return readEnv(name).value;
}

export function hasEnv(name) {
  return readEnv(name).value !== undefined;
}

/** 写入时双写（同一个值），让仍在读旧变量的外部调用方兼容；读取仍以新名为准。 */
export function setEnv(name, value) {
  const text = String(value);
  process.env[ENV_PREFIX + name] = text;
  process.env[LEGACY_PREFIX + name] = text;
}

/** 只设新名（迁移测试用；读旧名的旧代码看不到它，验证新名优先）。 */
export function setEnvNewOnly(name, value) {
  process.env[ENV_PREFIX + name] = String(value);
  delete process.env[LEGACY_PREFIX + name];
}

export function deleteEnv(name) {
  delete process.env[ENV_PREFIX + name];
  delete process.env[LEGACY_PREFIX + name];
}
