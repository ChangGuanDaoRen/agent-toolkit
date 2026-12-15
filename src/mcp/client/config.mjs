// MCP Client 配置：外部 MCP Server 清单（默认 mcp-servers.json）。
// 安全口径：
//   - 配置文件不存明文密钥：敏感的 env / headers 值必须写成 { "source": "env", "name": "ENV_NAME" }
//   - 日志与状态视图不输出 env / headers 的值
//   - Server ID 唯一、合法；传输只支持 stdio 与 Streamable HTTP
//   - HTTP 端点做 URL 检查（拒绝本机/私网地址与非 https），防 SSRF；测试可用 allowPrivateNetwork 放开
import fs from 'node:fs';
import path from 'node:path';
import { getEnv } from '../../core/env.mjs';

export const DEFAULT_MCP_CONFIG_NAME = 'mcp-servers.json';
const SENSITIVE_KEY_RE = /(token|key|secret|password|passwd|authorization|cookie|credential)/i;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;

export function resolveMcpConfigPaths({ projectRoot, workshopRoot } = {}) {
  const explicit = getEnv('MCP_CONFIG');
  if (explicit) return [path.resolve(explicit)];
  const out = [];
  if (projectRoot) out.push(path.join(projectRoot, DEFAULT_MCP_CONFIG_NAME));
  if (workshopRoot) {
    out.push(path.join(workshopRoot, '.agent-toolkit', DEFAULT_MCP_CONFIG_NAME));
    out.push(path.join(workshopRoot, '.my-workshop', DEFAULT_MCP_CONFIG_NAME));
    out.push(path.join(workshopRoot, DEFAULT_MCP_CONFIG_NAME));
  }
  return out;
}

export function isPrivateHost(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  if (h === '' || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true; // IPv6 私网/链路本地
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const [a, b] = h.split('.').map(Number);
    return a === 10 || a === 127 || a === 0
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127);
  }
  return false;
}

export function assertSafeHttpUrl(urlText, { allowPrivateNetwork = false } = {}) {
  let u;
  try {
    u = new URL(String(urlText));
  } catch {
    throw new Error(`MCP_CONFIG_INVALID_URL:${urlText}`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(`MCP_CONFIG_INVALID_URL:${urlText}（只允许 http/https）`);
  }
  if (u.protocol === 'http:' && !allowPrivateNetwork) {
    throw new Error(`MCP_INSECURE_URL:${urlText}（远程 MCP 需要 https）`);
  }
  if (!allowPrivateNetwork && isPrivateHost(u.hostname)) {
    throw new Error(`MCP_URL_BLOCKED:${u.hostname}（默认禁止访问本机/私网地址）`);
  }
  return u;
}

function resolveValue(spec, fieldName, serverId) {
  if (typeof spec === 'string') {
    if (SENSITIVE_KEY_RE.test(fieldName)) {
      throw new Error(`MCP_CONFIG_SECRET_INLINE:${serverId}:${fieldName}（敏感值必须用 {"source":"env","name":"..."}）`);
    }
    return spec;
  }
  if (spec && typeof spec === 'object' && spec.source === 'env' && typeof spec.name === 'string' && spec.name !== '') {
    const v = process.env[spec.name];
    if (v === undefined || v === '') throw new Error(`MCP_ENV_MISSING:${serverId}:${fieldName}:${spec.name}`);
    return v;
  }
  throw new Error(`MCP_CONFIG_INVALID:${serverId}:${fieldName}（值只能是字符串或 {source:"env",name:"..."}）`);
}

/** 把配置里的 env / headers 解析成实际值（在连接时调用；不落日志、不进状态输出）。 */
export function resolveServerSecrets(server) {
  const env = {};
  for (const [k, v] of Object.entries(server.env ?? {})) env[k] = resolveValue(v, k, server.id);
  const headers = {};
  for (const [k, v] of Object.entries(server.headers ?? {})) headers[k] = resolveValue(v, k, server.id);
  return { env, headers };
}

/** 可展示的 Server 视图：不含密钥值，URL 去掉 userinfo。 */
export function sanitizeServer(server) {
  let url;
  if (typeof server.url === 'string') {
    try {
      const u = new URL(server.url);
      url = `${u.protocol}//${u.host}${u.pathname}`;
    } catch {
      url = '(invalid)';
    }
  }
  const out = { id: server.id, transport: server.transport, enabled: server.enabled === true };
  if (server.command) out.command = server.command;
  if (Array.isArray(server.args)) out.args = [...server.args];
  if (url) out.url = url;
  if (server.env) out.envKeys = Object.keys(server.env);
  if (server.headers) out.headerKeys = Object.keys(server.headers);
  if (server.timeoutMs) out.timeoutMs = server.timeoutMs;
  return out;
}

function validateTransport(server, file) {
  const { id } = server;
  if (server.transport === 'stdio') {
    if (typeof server.command !== 'string' || server.command.trim() === '') {
      throw new Error(`MCP_CONFIG_INVALID:${file}:${id}:stdio 需要 command`);
    }
    if (server.args !== undefined && (!Array.isArray(server.args) || server.args.some((a) => typeof a !== 'string'))) {
      throw new Error(`MCP_CONFIG_INVALID:${file}:${id}:args 必须是字符串数组`);
    }
    return;
  }
  if (server.transport === 'http' || server.transport === 'streamable-http') {
    if (typeof server.url !== 'string' || server.url.trim() === '') {
      throw new Error(`MCP_CONFIG_INVALID:${file}:${id}:http 需要 url`);
    }
    return;
  }
  throw new Error(`MCP_CONFIG_INVALID:${file}:${id}:transport 只支持 stdio 或 http`);
}

export function validateServers(servers, file = '(inline)') {
  if (!Array.isArray(servers)) throw new Error(`MCP_CONFIG_INVALID:${file}:servers 必须是数组`);
  const seen = new Set();
  return servers.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`MCP_CONFIG_INVALID:${file}:server 条目不是对象`);
    const id = String(raw.id ?? '');
    if (!ID_RE.test(id)) throw new Error(`MCP_CONFIG_INVALID:${file}:id「${id}」不合法（小写字母数字，可带 _ -，1-41 位）`);
    if (seen.has(id)) throw new Error(`MCP_CONFIG_DUPLICATE:${file}:${id}`);
    seen.add(id);
    const transport = raw.transport === 'streamable-http' ? 'http' : raw.transport;
    const server = { ...raw, id, transport };
    validateTransport(server, file);
    if (raw.env !== undefined || raw.headers !== undefined) {
      const env = raw.env ?? {};
      const headers = raw.headers ?? {};
      for (const [k, v] of Object.entries(env)) {
        if (!(v && typeof v === 'object' && v.source === 'env') && SENSITIVE_KEY_RE.test(k)) {
          throw new Error(`MCP_CONFIG_SECRET_INLINE:${id}:${k}`);
        }
      }
      for (const [k, v] of Object.entries(headers)) {
        if (!(v && typeof v === 'object' && v.source === 'env') && SENSITIVE_KEY_RE.test(k)) {
          throw new Error(`MCP_CONFIG_SECRET_INLINE:${id}:${k}`);
        }
      }
    }
    return server;
  });
}

export function loadMcpConfig({ projectRoot, workshopRoot, configPath } = {}) {
  const candidates = configPath ? [path.resolve(configPath)] : resolveMcpConfigPaths({ projectRoot, workshopRoot });
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`MCP_CONFIG_INVALID:${file}:${err.message}`);
    }
    const servers = Array.isArray(data) ? data : data?.servers;
    if (!Array.isArray(servers)) throw new Error(`MCP_CONFIG_INVALID:${file}:需要 { "servers": [...] }`);
    return { file, servers: validateServers(servers, file) };
  }
  return { file: null, servers: [] };
}
