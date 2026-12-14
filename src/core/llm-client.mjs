// 模型调用的公共部分：组请求、发 HTTP、按 schema 校验、失败时让模型修一次。
// 这里只是管道，不含任何业务提示词——提示词属于各个函数本体（见 capabilities/）。
import crypto from 'node:crypto';
import { validate } from './validate.mjs';
import { loadConfig, llmEndpoint, configFiles, resolveKey } from './config.mjs';

const REPAIR_ATTEMPTS = 2;

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function notConfigured(what, sources) {
  // sources 来自起跑时的配置快照：报「实际读到了哪几份」，别在报错时再去读一遍环境变量
  const files = (Array.isArray(sources) && sources.length ? sources : configFiles()).join('、');
  const err = new Error(`LLM_NOT_CONFIGURED:${what}（配置文件：${files}；或环境变量）`);
  err.retryable = false;
  return err;
}

// 模型经常把 JSON 包在 ```json 里，或前面带一句解释。只剥壳，不做猜测性修复。
// 结构化抽取常要顶层数组，所以「数组开头」优先——否则 [{...},{...}] 会被切成单个对象。
function extractJson(text) {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenced) return fenced[1];
  const arrStart = trimmed.indexOf('[');
  const objStart = trimmed.indexOf('{');
  if (arrStart !== -1 && (objStart === -1 || arrStart < objStart)) {
    const end = trimmed.lastIndexOf(']');
    if (end > arrStart) return trimmed.slice(arrStart, end + 1);
  }
  if (objStart !== -1) {
    const end = trimmed.lastIndexOf('}');
    if (end > objStart) return trimmed.slice(objStart, end + 1);
  }
  return trimmed;
}

function normalizeUsage(usage) {
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  return {
    prompt_tokens: num(usage?.prompt_tokens),
    completion_tokens: num(usage?.completion_tokens),
    total_tokens: num(usage?.total_tokens ?? num(usage?.prompt_tokens) + num(usage?.completion_tokens)),
  };
}

async function callOnce({ url, key, model, messages, temperature, maxTokens, thinking, thinkingSpec, signal }) {
  const body = { model, messages, temperature, stream: false };
  if (Number.isInteger(maxTokens)) body.max_tokens = maxTokens;
  // 本地推理模型（如 Qwen3.5）默认把 token 花在思考上，正文会为空；配置 thinking:false 时按 llama-server 约定关掉
  if (thinking === false) body.chat_template_kwargs = { enable_thinking: false };
  // my-agent 传来的已解析档位（DeepSeek 的 thinking.type、网关的 reasoning_effort 等），原样发
  if (thinkingSpec && typeof thinkingSpec === 'object') {
    if (thinkingSpec.thinking && typeof thinkingSpec.thinking === 'object') body.thinking = thinkingSpec.thinking;
    if (typeof thinkingSpec.reasoning_effort === 'string' && thinkingSpec.reasoning_effort !== '') body.reasoning_effort = thinkingSpec.reasoning_effort;
    if (thinkingSpec.thinking === false) body.chat_template_kwargs = { enable_thinking: false };
  }

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal,
    });
  } catch (cause) {
    if (cause?.name === 'AbortError') throw cause;
    const err = new Error(`LLM_NETWORK:${cause?.message ?? cause}`);
    err.retryable = true;
    throw err;
  }

  let data;
  try { data = await response.json(); } catch { data = null; }

  if (response.status === 401) {
    const err = new Error('LLM_UNAUTHORIZED:密钥被上游拒绝（检查 config 里的 key、keyEnv、keyFile）');
    err.retryable = false;
    throw err;
  }
  if (!response.ok) {
    const detail = data?.error?.message ?? data?.message ?? `HTTP ${response.status}`;
    const err = new Error(`LLM_HTTP_${response.status}:${detail}`);
    err.retryable = response.status === 429 || response.status >= 500;
    throw err;
  }

  const content = data?.choices?.[0]?.message?.content;
  // 空正文不在这里判死：可能是思考把 maxTokens 吃光了，交给上面带降级重试一次
  return { content: typeof content === 'string' ? content : '', usage: normalizeUsage(data?.usage), model: data?.model ?? model };
}

/**
 * 一次完整的模型调用。
 * system / user 由调用它的函数写死，不接受外部拼装；schema 给了就必须过校验。
 * 返回 { text, json?, model, usage, promptSha256, outputSha256, attempts }
 */
// 任务级模型角色：按活挑模型，不按厂商排列。配置写在 config 的 llm.roles：
//   "roles": { "extraction": "model-a", "judge": { "model": "model-b" } }
export const MODEL_ROLES = ['general', 'reasoning', 'coding', 'vision', 'long_context', 'extraction', 'judge'];

function roleModel(llm, role, sources) {
  const roles = llm?.roles && typeof llm.roles === 'object' ? llm.roles : {};
  const entry = roles[role];
  if (entry === undefined || entry === null || entry === '') {
    const err = new Error(`MODEL_ROLE_UNSET:${role}（在 config 的 llm.roles 里配：${MODEL_ROLES.join('、')}）`);
    err.retryable = false;
    throw err;
  }
  const value = typeof entry === 'string' ? entry : entry?.model;
  if (typeof value !== 'string' || value.trim() === '') {
    const err = new Error(`MODEL_ROLE_UNSET:${role}（llm.roles.${role} 要写模型 id，或 { model: id }）`);
    err.retryable = false;
    throw err;
  }
  return value.trim();
}

export async function complete({ system, user, schema, model, role, temperature = 0, maxTokens, signal, config }) {
  // config 由执行器在起跑时定格后从 ctx 传下来；直接调用（CLI 单测）时才现场读一遍。
  const { llm, sources } = config ?? loadConfig();
  const roleName = typeof role === 'string' ? role.trim() : '';
  if (roleName !== '' && !MODEL_ROLES.includes(roleName)) {
    const err = new Error(`MODEL_ROLE_UNKNOWN:${roleName}（可用：${MODEL_ROLES.join('、')}）`);
    err.retryable = false;
    throw err;
  }
  // 显式给了 model 就以它为准；否则按角色挑；都没有才用默认模型
  const chosenModel = model ?? (roleName !== '' ? roleModel(llm, roleName, sources) : (typeof llm.model === 'string' ? llm.model.trim() : ''));
  const url = llmEndpoint(llm);
  if (url === '') throw notConfigured('llm.url 或 llm.baseUrl', sources);
  const key = resolveKey(llm);
  if (key === '') throw notConfigured('llm.key 或 llm.keyEnv 或 llm.keyFile', sources);
  if (chosenModel === '') throw notConfigured('llm.model', sources);

  const messages = [];
  if (typeof system === 'string' && system !== '') messages.push({ role: 'system', content: system });
  let userContent = user;
  if (schema) {
    userContent += `\n\n只输出一个 JSON 值（对象或数组），不要解释，不要代码块。必须满足这个 JSON Schema：\n${JSON.stringify(schema)}`;
  }
  messages.push({ role: 'user', content: userContent });

  const promptSha256 = sha256(JSON.stringify({ system, user, schema: schema ?? null, model: chosenModel }));

  let attempts = 0;
  let lastError = null;
  // 修正调用也是真花钱：每次的 usage 都累加，别只返回最后一次（原来前几次的用量全丢了）
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const addUsage = (reported) => {
    if (!reported || typeof reported !== 'object') return;
    usage.prompt_tokens += reported.prompt_tokens ?? 0;
    usage.completion_tokens += reported.completion_tokens ?? 0;
    usage.total_tokens += reported.total_tokens ?? 0;
  };
  while (attempts < REPAIR_ATTEMPTS) {
    attempts += 1;
    signal?.throwIfAborted?.();
    let result = await callOnce({ url, key, model: chosenModel, messages, temperature, maxTokens, thinking: llm.thinking, thinkingSpec: llm.thinkingSpec, signal });
    addUsage(result.usage);
    // 思考开着、预算又小的时候，有的模型会把 maxTokens 全花在推理上，正文为空。
    // 同一模型再试一次、只把思考关掉（不换模型），拿到正文总比交回空串强。
    const spec = llm.thinkingSpec;
    const thinkingActive = spec && (spec.thinking?.type === 'enabled' || (typeof spec.reasoning_effort === 'string' && spec.reasoning_effort !== ''));
    if (result.content.trim() === '' && thinkingActive) {
      result = await callOnce({
        url, key, model: chosenModel, messages, temperature, maxTokens,
        thinking: llm.thinking,
        thinkingSpec: { ...spec, thinking: { type: 'disabled' }, reasoning_effort: null },
        signal,
      });
      addUsage(result.usage);
    }
    if (result.content.trim() === '') {
      const err = new Error('LLM_BAD_RESPONSE:choices[0].message.content 为空（关掉思考后仍为空）');
      err.retryable = true;
      throw err;
    }

    if (!schema) {
      return {
        text: result.content,
        model: result.model,
        usage: { ...usage },
        promptSha256,
        outputSha256: sha256(result.content),
        attempts,
      };
    }

    let json;
    try {
      json = JSON.parse(extractJson(result.content));
      validate(json, schema);
    } catch (cause) {
      lastError = cause;
      messages.push({ role: 'assistant', content: result.content });
      messages.push({
        role: 'user',
        content: `上一次输出无法通过校验：${String(cause?.message ?? cause)}\n只输出修正后的 JSON 值，不要解释。`,
      });
      continue;
    }

    return {
      text: result.content,
      json,
      model: result.model,
      usage: { ...usage },
      promptSha256,
      outputSha256: sha256(result.content),
      attempts,
    };
  }

  const err = new Error(`LLM_OUTPUT_INVALID:${String(lastError?.message ?? lastError)}`);
  err.retryable = false;
  throw err;
}
