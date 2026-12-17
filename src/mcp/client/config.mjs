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

/** 单个 IP 字面量是否属于私网/保留/回环/链路本地/云元数据。 */
export function isPrivateAddress(address) {
  const raw = String(address ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (raw === '') return true;
  // IPv4-mapped IPv6（::ffff:127.0.0.1 或 ::ffff:7f00:1）
  const mapped = /^::ffff:(.+)$/.exec(raw);
  if (mapped) {
    const tail = mapped[1];
    if (/^\d+\.\d+\.\d+\.\d+$/.test(tail)) return isPrivateAddress(tail);
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return true;
  }
  if (raw === '::' || raw === '::1' || raw === '0:0:0:0:0:0:0:0' || raw === '0:0:0:0:0:0:0:1') return true;
  if (raw.startsWith('fc') || raw.startsWith('fd')) return true; // IPv6 ULA fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(raw) || raw.startsWith('fe80')) return true; // link-local fe80::/10
  if (raw.startsWith('ff')) return true; // multicast
  if (/^\d+\.\d+\.\d+\.\d+$/.test(raw)) {
    const [a, b] = raw.split('.').map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 169 && b === 254) // link-local + 云元数据 169.254.169.254
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127) // CGNAT
      || (a === 198 && (b === 18 || b === 19)) // benchmarking
      || a >= 224; // multicast / reserved
  }
  return false;
}

export function isPrivateHost(hostname) {
  const h = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === '' || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h.includes(':')) return isPrivateAddress(h);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return isPrivateAddress(h);
  return false;
}

/** DNS 解析检查：域名解析出的任一地址属于私网/保留即拒绝（防 DNS 指向内网与简单 rebinding）。 */
function isLoopbackAddress(address) {
  const h = String(address ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '::1' || h === '0:0:0:0:0:0:0:1' || h.startsWith('127.') || h.startsWith('::ffff:127.');
}

export function normalizeLoopbackPolicy(value) {
  if (!value) return null;
  const raw = value === true ? {} : (typeof value === 'object' && !Array.isArray(value) ? value : null);
  if (!raw) throw new Error('MCP_CONFIG_INVALID:loopback 只支持 true 或 {hosts,ports,paths}');
  const hosts = Array.isArray(raw.hosts) ? raw.hosts.map((h) => String(h).toLowerCase()) : ['127.0.0.1', 'localhost', '::1'];
  for (const h of hosts) {
    if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1') throw new Error(`MCP_CONFIG_INVALID:loopback.hosts 只允许 127.0.0.1 / localhost / ::1，收到 ${h}`);
  }
  if (raw.ports !== undefined && (!Array.isArray(raw.ports) || raw.ports.some((p) => !Number.isInteger(Number(p)) || Number(p) < 1 || Number(p) > 65535))) {
    throw new Error('MCP_CONFIG_INVALID:loopback.ports 必须是 1-65535 的端口数组');
  }
  if (raw.paths !== undefined && (!Array.isArray(raw.paths) || raw.paths.some((p) => typeof p !== 'string' || !p.startsWith('/')))) {
    throw new Error('MCP_CONFIG_INVALID:loopback.paths 必须是以 / 开头的路径前缀数组');
  }
  return {
    enabled: true,
    hosts: [...new Set(hosts)],
    ports: Array.isArray(raw.ports) ? [...new Set(raw.ports.map(Number))] : [],
    paths: Array.isArray(raw.paths) ? [...new Set(raw.paths.map(String))] : [],
  };
}

export async function assertSafeResolvedHost(hostname, { allowPrivateNetwork = false, loopbackOnly = false } = {}) {
  if (allowPrivateNetwork && !loopbackOnly) return [];
  const h = String(hostname ?? '').replace(/^\[|\]$/g, '');
  if (loopbackOnly) {
    if (!isPrivateHost(h)) throw new Error(`MCP_URL_BLOCKED:${h}（loopback 服务必须是本机地址）`);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) {
      if (!isLoopbackAddress(h)) throw new Error(`MCP_URL_BLOCKED:${h}（只允许 loopback 地址）`);
      return [h];
    }
  } else if (isPrivateHost(h)) {
    throw new Error(`MCP_URL_BLOCKED:${h}（默认禁止访问本机/私网地址）`);
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) return [h];
  const dns = await import('node:dns/promises');
  let records = [];
  try {
    records = await dns.lookup(h, { all: true, verbatim: true });
  } catch (err) {
    throw new Error(`MCP_DNS_FAILED:${h}:${err?.code ?? err?.message ?? err}`);
  }
  for (const rec of records) {
    if (loopbackOnly ? !isLoopbackAddress(rec.address) : isPrivateAddress(rec.address)) {
      throw new Error(`MCP_URL_BLOCKED:${h} 解析到不允许的地址 ${rec.address}`);
    }
  }
  return records.map((r) => r.address);
}

/**
 * URL 安全检查：协议、主机、凭据、allowlist。
 * allowPrivateNetwork 与 allowInsecureHttp 是两个独立开关：
 *   - 本机测试放行私网不等于允许公网 http；
 *   - 公网 http 永不携带 Authorization 头（由 manager 拒绝）。
 */
export function assertSafeHttpUrl(urlText, { allowPrivateNetwork = false, allowInsecureHttp = false, allowedHosts = null, loopbackPolicy = null } = {}) {
  let u;
  try {
    u = new URL(String(urlText));
  } catch {
    throw new Error(`MCP_CONFIG_INVALID_URL:${redactSecrets(urlText)}`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(`MCP_CONFIG_INVALID_URL:${redactSecrets(urlText)}（只允许 http/https）`);
  }
  if (u.username || u.password) {
    throw new Error('MCP_URL_CREDENTIALS:URL 里不能带 userinfo 凭据，请用 headers 的 {source:"env"}');
  }
  if (Array.isArray(allowedHosts) && allowedHosts.length > 0) {
    const allowed = allowedHosts.map((item) => String(item).toLowerCase());
    if (!allowed.includes(u.hostname.toLowerCase())) {
      throw new Error(`MCP_HOST_NOT_ALLOWED:${u.hostname}（allowlist: ${allowed.join(', ')}）`);
    }
  }
  if (loopbackPolicy?.enabled) {
    const host = u.hostname.toLowerCase();
    if (!loopbackPolicy.hosts.includes(host)) throw new Error(`MCP_URL_BLOCKED:${u.hostname}（该 Server 只允许配置的 loopback 主机：${loopbackPolicy.hosts.join(', ')}）`);
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (loopbackPolicy.ports.length > 0 && !loopbackPolicy.ports.includes(port)) {
      throw new Error(`MCP_URL_BLOCKED:${u.hostname}:${port}（该 Server 只允许端口：${loopbackPolicy.ports.join(', ')}）`);
    }
    if (loopbackPolicy.paths.length > 0 && !loopbackPolicy.paths.some((prefix) => u.pathname === prefix || u.pathname.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))) {
      throw new Error(`MCP_URL_BLOCKED:${u.pathname}（该 Server 只允许路径前缀：${loopbackPolicy.paths.join(', ')}）`);
    }
    return u;
  }
  if (u.protocol === 'http:' && !allowInsecureHttp) {
    throw new Error(`MCP_INSECURE_URL:${redactSecrets(urlText)}（远程 MCP 需要 https；本地测试需显式 allowInsecureHttp）`);
  }
  if (!allowPrivateNetwork && isPrivateHost(u.hostname)) {
    throw new Error(`MCP_URL_BLOCKED:${u.hostname}（默认禁止访问本机/私网地址）`);
  }
  return u;
}

/** 脱敏：URL query 里的 token/key 等值、Bearer 串。用于错误与日志。 */
export function redactSecrets(text) {
  return String(text ?? '')
    .replace(/([?&](?:token|key|api_key|apikey|secret|password|access_token|refresh_token)=)[^&\s]+/gi, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/(x-access-token:)[A-Za-z0-9._~+/=-]+/gi, '$1***');
}

const SENSITIVE_ARG_RE = /(token|secret|password|passwd|api[-_]?key|authorization|cookie)/i;

function redactArg(arg) {
  const text = String(arg);
  if (SENSITIVE_ARG_RE.test(text)) {
    const eq = text.indexOf('=');
    if (eq > 0) return `${text.slice(0, eq + 1)}***`;
    return '***';
  }
  if (/^[A-Za-z0-9._~+/=-]{24,}$/.test(text) && /[0-9]/.test(text) && /[A-Za-z]/.test(text)) return '***';
  return redactSecrets(text);
}

/** 子进程环境隔离：只给系统必需的运行变量 + 显式配置的 env / inheritEnv 白名单，不继承 LLM Key 等无关密钥。 */
const BASE_CHILD_ENV_KEYS = [
  'PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'ComSpec', 'COMSPEC',
  'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'OS', 'PROCESSOR_ARCHITECTURE',
];

export function buildChildEnvironment(serverConfig = {}, baseEnv = process.env) {
  const out = {};
  for (const key of BASE_CHILD_ENV_KEYS) {
    if (typeof baseEnv[key] === 'string') out[key] = baseEnv[key];
  }
  const inherit = Array.isArray(serverConfig.inheritEnv) ? serverConfig.inheritEnv : [];
  for (const key of inherit) {
    if (typeof key === 'string' && typeof baseEnv[key] === 'string') out[key] = baseEnv[key];
  }
  const secrets = resolveServerSecrets(serverConfig);
  for (const [key, value] of Object.entries(secrets.env)) out[key] = value;
  return out;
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
  if (Array.isArray(server.args)) out.args = server.args.map((arg) => redactArg(arg));
  if (url) out.url = url;
  if (server.env) out.envKeys = Object.keys(server.env);
  if (server.headers) out.headerKeys = Object.keys(server.headers);
  if (server.tools) out.tools = Object.fromEntries(Object.entries(server.tools).map(([name, p]) => [name, { ...p }]));
  if (server.timeoutMs) out.timeoutMs = server.timeoutMs;
  if (server.loopback !== undefined) out.loopback = server.loopback;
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
    if (server.loopback !== undefined) {
      try { normalizeLoopbackPolicy(server.loopback); }
      catch (err) { throw new Error(`MCP_CONFIG_INVALID:${file}:${id}:${err.message}`); }
    }
    if (server.tools !== undefined) {
      if (!server.tools || typeof server.tools !== 'object' || Array.isArray(server.tools)) {
        throw new Error(`MCP_CONFIG_INVALID:${file}:${id}:tools 必须是 { 工具名: 策略 } 对象`);
      }
      for (const [toolName, policy] of Object.entries(server.tools)) {
        if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
          throw new Error(`MCP_CONFIG_INVALID:${file}:${id}:tools.${toolName} 不是对象`);
        }
        if (policy.trust !== undefined && !['read_only', 'external_write', 'unknown'].includes(policy.trust)) {
          throw new Error(`MCP_CONFIG_INVALID:${file}:${id}:tools.${toolName}.trust`);
        }
        if (policy.approval !== undefined && !['none', 'required', 'policy'].includes(policy.approval)) {
          throw new Error(`MCP_CONFIG_INVALID:${file}:${id}:tools.${toolName}.approval`);
        }
        if (policy.idempotency !== undefined && !['idempotent', 'non_idempotent', 'unknown'].includes(policy.idempotency)) {
          throw new Error(`MCP_CONFIG_INVALID:${file}:${id}:tools.${toolName}.idempotency`);
        }
        if (policy.exposure !== undefined && !['direct', 'workflow', 'internal'].includes(policy.exposure)) {
          throw new Error(`MCP_CONFIG_INVALID:${file}:${id}:tools.${toolName}.exposure`);
        }
      }
    }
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
