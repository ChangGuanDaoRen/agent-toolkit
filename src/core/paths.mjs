// 路径边界判断：一律按「实际路径」算，不再用字符串前缀拍脑袋。
// 存在的部分走 realpathSync.native（Windows 上会把 junction / symlink 展开成真实目标），
// 不存在的尾巴原样接回去，这样「还没创建的文件」也能判边界。
import fs from 'node:fs';
import path from 'node:path';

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
