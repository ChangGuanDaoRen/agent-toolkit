// 路径边界判断：一律按「实际路径」算，不再用字符串前缀拍脑袋。
// 存在的部分走 realpathSync.native（Windows 上会把 junction / symlink 展开成真实目标），
// 不存在的尾巴原样接回去，这样「还没创建的文件」也能判边界。
import fs from 'node:fs';
import path from 'node:path';
import { getEnv } from './env.mjs';

/**
 * 把 p 解析成真实绝对路径：逐步向上找到第一个真实存在的祖先，对它 realpath，
 * 再把中间那些不存在的目录名按原顺序接回去。
 */
export function realResolve(p, base) {
  let cur = path.resolve(base, p);
  const tail = [];
  for (;;) {
    try {
      cur = fs.realpathSync.native(cur);
      break;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) break; // 到根了还不存在，就用当前值
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
  return tail.length ? path.join(cur, ...tail) : cur;
}

// 去 realpath（不存在就按字面解析），再去掉末尾分隔符；Windows 不区分大小写，统一小写再比
function normalizedReal(target) {
  let out;
  try {
    out = fs.realpathSync.native(target);
  } catch {
    out = path.resolve(target);
  }
  while (out.length > 1 && (out.endsWith(path.sep) || out.endsWith('/'))) {
    out = out.slice(0, -1);
  }
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

/**
 * full 是否在 base 之内（full === base 也算在之内）。
 * 两边各自 realpath 一遍，等于把两边的链接都展开后再比，避免「链接指到界外」绕过。
 */
export function isInside(full, base) {
  const realFull = normalizedReal(full);
  const realBase = normalizedReal(base);
  if (realFull === realBase) return true;
  return realFull.startsWith(realBase + path.sep);
}


// 秘密区域：所有委员（Host/Toolkit）全盘可读，但用户指定的秘密目录必须在入口拒绝。
const DEFAULT_SECRET_DIRS = ['C:/my/key'];

function secretDirs(options = {}) {
  const fromEnv = String(getEnv('SECRET_DIRS') ?? '').split(/[;\n]/).map((item) => item.trim()).filter(Boolean);
  if (fromEnv.length > 0) return [...new Set(fromEnv.map((item) => path.resolve(item)))];
  if (options.root) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(options.root, 'data', 'secret-dirs.json'), 'utf8'));
      const list = Array.isArray(cfg) ? cfg : (Array.isArray(cfg?.dirs) ? cfg.dirs : []);
      const dirs = list.map((item) => String(item ?? '').trim()).filter(Boolean).map((item) => path.resolve(item));
      if (dirs.length > 0) return [...new Set(dirs)];
    } catch { /* 没配置用默认 */ }
  }
  return DEFAULT_SECRET_DIRS;
}

function hasAds(target) {
  if (process.platform !== 'win32') return false;
  const text = String(target ?? '');
  const body = /^[A-Za-z]:/.test(text) ? text.slice(2) : text;
  return body.includes(':');
}

export function secretPathOf(target, options = {}) {
  const raw = String(target ?? '').trim();
  if (raw === '') return null;
  if (hasAds(raw)) return 'ADS';
  for (const dir of secretDirs(options)) {
    if (isInside(raw, dir)) return dir;
  }
  return null;
}

export function mentionsSecretPath(text, options = {}) {
  const raw = String(text ?? '');
  if (raw === '') return null;
  const lower = raw.toLowerCase().replace(/\\/g, '/');
  for (const dir of secretDirs(options)) {
    const normalized = String(dir).toLowerCase().replace(/\\/g, '/').replace(/\/$/, '');
    if (normalized && lower.includes(normalized)) return dir;
  }
  return null;
}

export function isSecretPath(target, options = {}) {
  return secretPathOf(target, options) !== null;
}

export function assertNotSecretPath(target, options = {}) {
  const hit = secretPathOf(target, options);
  if (!hit) return;
  const err = new Error(`SECRET_PATH_DENIED:${target}（位于秘密区域 ${hit}，禁止读取或写入）`);
  err.retryable = false;
  err.code = 'SECRET_PATH_DENIED';
  throw err;
}

export { secretDirs };
