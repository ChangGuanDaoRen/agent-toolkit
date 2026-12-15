// 实例：一组常用的能力参数。工作流步骤写 use:"实例名"，input 里的同名参数覆盖实例。
// 以前这段只在 MCP 的 run_inline 里展开，于是「文件里的工作流能写 use」只写在 README 上，
// 真放进 programs/ 就会被当成「缺 capability」拒掉。现在放进核心：文件工作流、内联程序、
// 续跑时从存档取回的工作流，都走同一套展开规则。
import { getEnv } from './env.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 会读的实例文件，先工作区后项目级（后者只作兜底）。 */
export function instancesFiles() {
  const files = [];
  const dataDir = getEnv('DATA_DIR');
  if (dataDir) files.push(path.join(path.resolve(dataDir), 'instances.json'));
  files.push(path.join(PROJECT_ROOT, 'data', 'instances.json'));
  return files;
}

/** 读第一份能解析的实例文件；没有就是空表，不算错。 */
export function loadInstances() {
  for (const file of instancesFiles()) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    } catch { /* 没这个文件或不是 JSON，接着看下一个 */ }
  }
  return {};
}

/**
 * 把步骤里的 use 换成 capability + input。
 * - 实例里有 capability、步骤里没写 capability 时用实例的；
 * - input 浅合并，步骤里的同名参数优先；
 * - 实例名不存在直接报 INSTANCE_NOT_FOUND（带可读的文件清单，别让人猜放哪）。
 */
export function expandInstances(steps, instances = loadInstances()) {
  if (!Array.isArray(steps)) return steps;
  return steps.map((step) => {
    if (!step || typeof step.use !== 'string') return step;
    const instance = instances[step.use];
    if (!instance || typeof instance !== 'object') {
      throw new Error(`INSTANCE_NOT_FOUND:${step.use}（实例写在 ${instancesFiles().join(' 或 ')}；格式见 instances.example.json）`);
    }
    const merged = {
      ...step,
      input: { ...(instance.input ?? {}), ...(step.input ?? {}) },
    };
    if (typeof merged.capability !== 'string' && typeof instance.capability === 'string') merged.capability = instance.capability;
    delete merged.use;
    return merged;
  });
}
