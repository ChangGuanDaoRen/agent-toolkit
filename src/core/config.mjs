// 配置解析：模型调用配置放在**项目里**，不放用户主目录。
// 这是一个可以发布到 GitHub 的项目，别人只需把自己的配置写在自己克隆的目录里。
//
// 读取顺序（后者覆盖前者）：
//   1. <仓库>/config.json                 项目级（已在 .gitignore，发布版不带）
//   2. <工作区>/.my-workshop/config.json     工作区级覆盖（设了 MY_WORKSHOP_WORKSHOP_DIR 才有）
//   3. 环境变量 MY_WORKSHOP_LLM_*          最高优先级
// 设了 MY_WORKSHOP_CONFIG 时只用它一个文件（测试、CI、多环境固定配置用），不再叠加上面的。
// 文件形状：
//   { "llm": { "baseUrl": "...", "url": "...", "model": "...", "key": "..." } }
// url 是完整端点；baseUrl 只给前缀，自动补 /chat/completions。url 优先。
import { getEnv } from './env.mjs';
import { currentWorkspaceRoot } from './workspace.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..', '..');
const PROJECT_CONFIG = path.join(PROJECT_ROOT, 'config.json');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 按优先级列出会被读取的配置文件（不检查存在性）。设了 MY_WORKSHOP_CONFIG 时只认它。 */
export function configFiles() {
  const explicit = getEnv('CONFIG');
  if (explicit) return [path.resolve(explicit)];
  const files = [PROJECT_CONFIG];
  const workshop = currentWorkspaceRoot();
  if (workshop) {
    const root = path.resolve(workshop);
    // 新目录优先、旧目录兜底：两个都读（后者覆盖前者会让旧目录赢，所以只把存在的放进去）
    const legacy = path.join(root, '.my-workshop', 'config.json');
    const next = path.join(root, '.agent-toolkit', 'config.json');
    if (fs.existsSync(legacy)) files.push(legacy);
    if (fs.existsSync(next)) files.push(next);
  }
  return files;
}

function envOverrides() {
  const env = {};
  if (getEnv('LLM_URL')) {
    env.url = getEnv('LLM_URL');
    env.baseUrl = undefined; // 完整 url 与 baseUrl 只能活一个
  } else if (getEnv('LLM_BASE_URL')) {
    env.baseUrl = getEnv('LLM_BASE_URL');
    env.url = undefined;
  }
  if (getEnv('LLM_KEY')) env.key = getEnv('LLM_KEY');
  if (getEnv('LLM_MODEL')) env.model = getEnv('LLM_MODEL');
  // 由 my-agent 传进来的思考档位：Agent选的是什么，能力就按什么发（不在这里重新猜厂商）
  if (getEnv('LLM_THINKING')) {
    try {
      const spec = JSON.parse(getEnv('LLM_THINKING'));
      if (spec && typeof spec === 'object') env.thinkingSpec = spec;
    } catch { /* 坏 JSON 当没给，不拦启动 */ }
  }
  return env;
}

/** 解析出最终配置：{ llm: { url, baseUrl, key, model }, sources: [实际读到的文件] } */
export function loadConfig() {
  let llm = {};
  const sources = [];
  for (const file of configFiles()) {
    const data = readJson(file);
    if (!data || typeof data !== 'object') continue;
    sources.push(file);
    if (data.llm && typeof data.llm === 'object' && !Array.isArray(data.llm)) {
      llm = { ...llm, ...data.llm };
    }
  }

  const env = envOverrides();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete llm[key];
    else llm[key] = value;
  }
  return { llm, sources };
}

/** 把 url / baseUrl 归一成完整端点；两个都没有返回空串。 */
export function llmEndpoint(llm) {
  const url = typeof llm?.url === 'string' ? llm.url.trim() : '';
  if (url !== '') return url;
  const base = typeof llm?.baseUrl === 'string' ? llm.baseUrl.trim() : '';
  if (base === '') return '';
  const trimmed = base.replace(/\/+$/, '');
  return trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`;
}

/**
 * 密钥解析：密钥不写在配置文件里也能用。
 * 优先级：llm.key（明文，老办法） → 环境变量 keyEnv → 密钥文件 keyFile 里的 env[keyEnv]。
 * keyFile 形如 {"env":{"OPENAI_API_KEY":"sk-..."}}；可以指向自己的密钥库。
 * 仓库里不放任何真实路径与密钥，这些只写在 gitignore 掉的 config.json 里。
 */
export function resolveKey(llm) {
  const direct = typeof llm?.key === 'string' ? llm.key.trim() : '';
  if (direct !== '') return direct;

  const envName = typeof llm?.keyEnv === 'string' ? llm.keyEnv.trim() : '';
  if (envName !== '' && typeof process.env[envName] === 'string' && process.env[envName].trim() !== '') {
    return process.env[envName].trim();
  }

  const file = typeof llm?.keyFile === 'string' ? llm.keyFile.trim() : '';
  if (file !== '' && envName !== '') {
    const data = readJson(path.resolve(file));
    const value = data?.env?.[envName];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

/** 给 CLI / 日志用的脱敏视图：只报密钥有没有、多长，不报内容。 */
export function describeConfig() {
  const { llm, sources } = loadConfig();
  const key = resolveKey(llm);
  return {
    sources,
    projectConfig: PROJECT_CONFIG,
    llm: {
      endpoint: llmEndpoint(llm),
      baseUrl: llm.baseUrl ?? null,
      model: llm.model ?? null,
      keyConfigured: key !== '',
      keyLength: key.length,
      keySource: typeof llm.key === 'string' && llm.key.trim() !== ''
        ? 'config.key'
        : (typeof llm.keyEnv === 'string' && llm.keyEnv !== '' ? `env/keyFile:${llm.keyEnv}` : 'none'),
      keyFile: llm.keyFile ?? null,
    },
  };
}
