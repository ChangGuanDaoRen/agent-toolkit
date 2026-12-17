// MCP Client Manager：通过官方 SDK 连接外部 MCP Server（stdio / Streamable HTTP），
// 把远程工具注册成 `mcp.<server>.<tool>` 的统一 Capability，并负责生命周期、超时/取消、
// 断线重连、工具刷新、禁用与密钥脱敏。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import { registerCapability, unregisterCapability } from '../../core/registry.mjs';
import { buildMcpCapability, resolveToolPolicy, setMcpManager } from '../../providers/mcp.mjs';
import {
  loadMcpConfig,
  resolveServerSecrets,
  sanitizeServer,
  assertSafeHttpUrl,
  assertSafeResolvedHost,
  normalizeLoopbackPolicy,
  buildChildEnvironment,
  redactSecrets,
} from './config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..', '..', '..');
const DEFAULT_TIMEOUT_MS = 60_000;

function logLine(...parts) {
  try {
    process.stderr.write(`[mcp-client] ${parts.join(' ')}\n`);
  } catch {
    /* ignore */
  }
}

function makeFetchGuard(options) {
  const { allowPrivateNetwork = false, allowInsecureHttp = false, allowedHosts = null, loopbackPolicy = null } = options;
  return async function guardedFetch(input, init = {}) {
    let current = String(input);
    for (let hop = 0; hop < 5; hop += 1) {
      const u = assertSafeHttpUrl(current, { allowPrivateNetwork, allowInsecureHttp, allowedHosts, loopbackPolicy });
      await assertSafeResolvedHost(u.hostname, { allowPrivateNetwork: allowPrivateNetwork || Boolean(loopbackPolicy?.enabled), loopbackOnly: Boolean(loopbackPolicy?.enabled) });
      // 明文 http 且不是本地私网放行时，不发送任何凭据头；其余情况保持 SDK 传进来的 Headers 实例原样
      // （不能把 Headers 展开成普通对象，否则 Accept / content-type 等会丢）。
      let headers = init.headers;
      if (u.protocol === 'http:' && !allowPrivateNetwork && !loopbackPolicy?.enabled) {
        const h = new Headers(init.headers ?? {});
        for (const key of [...h.keys()]) {
          if (/authorization|cookie|token|key/i.test(key)) h.delete(key);
        }
        headers = h;
      }
      const res = await fetch(current, { ...init, headers, redirect: 'manual' });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (loc) {
          // 重定向目标同样做协议/主机/解析检查（多级跳转逐跳检查）
          current = new URL(loc, current).href;
          continue;
        }
      }
      return res;
    }
    throw new Error('MCP_TOO_MANY_REDIRECTS');
  };
}

/**
 * 创建 Manager。
 * options:
 *   config: { servers: [...] }（已校验）或 undefined → 自动从 mcp-servers.json 读
 *   configPath, projectRoot, workshopRoot
 *   allowPrivateNetwork: 测试本地 HTTP 服务时放开（生产默认 false）
 *   log: (line) => void（自定义日志；默认写 stderr，不含密钥）
 */
export function createMcpClientManager(options = {}) {
  const {
    allowPrivateNetwork = false,
    allowInsecureHttp = false,
    allowedHosts = null,
    log = logLine,
    autoRegister = true,
    timeoutMs: defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;

  let loaded;
  if (options.config) {
    loaded = { file: options.configPath ?? '(inline)', servers: options.config.servers ?? options.config };
  } else {
    loaded = loadMcpConfig({
      projectRoot: options.projectRoot ?? PROJECT_ROOT,
      workshopRoot: options.workshopRoot,
      configPath: options.configPath,
    });
  }

  const states = new Map();
  let closed = false;

  function makeState(raw) {
    return {
      config: raw,
      enabled: raw.enabled === true,
      status: raw.enabled === true ? 'disconnected' : 'disabled',
      client: null,
      transport: null,
      tools: [],
      registered: [],
      error: null,
      lastConnectedAt: null,
      connecting: null,
    };
  }

  for (const raw of loaded.servers) states.set(raw.id, makeState(raw));

  function serverOf(id) {
    const st = states.get(id);
    if (!st) throw new Error(`MCP_SERVER_UNKNOWN:${id}`);
    return st;
  }

  function buildTransport(server) {
    const secrets = resolveServerSecrets(server);
    if (server.transport === 'stdio') {
      // 子进程环境隔离：只给系统必需变量 + 显式 env / inheritEnv 白名单，不继承 LLM Key 等无关密钥
      const env = buildChildEnvironment(server, process.env);
      return new StdioClientTransport({
        command: server.command,
        args: Array.isArray(server.args) ? [...server.args] : [],
        cwd: server.cwd ? path.resolve(server.cwd) : undefined,
        env,
        stderr: server.stderr === 'inherit' ? 'inherit' : 'pipe',
        // 与 Server 端一致：默认 10MB 上限对长文本/批量输入不够，放宽到 64MB（可按 server 配置覆盖）
        maxBufferSize: Number.isInteger(server.maxBufferSize) && server.maxBufferSize > 0 ? server.maxBufferSize : 64 * 1024 * 1024,
      });
    }
    const loopbackPolicy = normalizeLoopbackPolicy(server.loopback);
    const url = assertSafeHttpUrl(server.url, { allowPrivateNetwork, allowInsecureHttp, allowedHosts, loopbackPolicy });
    const headers = { ...secrets.headers };
    if (loopbackPolicy?.enabled) log(`[mcp-client] ${server.id} 使用按 Server 配置的 loopback 访问（${url.host}${url.pathname}）`);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers },
      redirectPolicy: 'same-origin',
      fetch: makeFetchGuard({ allowPrivateNetwork, allowInsecureHttp, allowedHosts, loopbackPolicy }),
    });
    return transport;
  }

  function unregisterServerTools(st) {
    for (const id of st.registered) {
      try {
        unregisterCapability(id);
      } catch {
        /* ignore */
      }
    }
    st.registered = [];
  }

  function registerServerTools(st) {
    unregisterServerTools(st);
    if (!autoRegister || !st.enabled) return;
    for (const tool of st.tools) {
      if (!tool || typeof tool.name !== 'string' || tool.name === '') continue;
      const def = buildMcpCapability({
        serverId: st.config.id,
        tool,
        serverConfig: st.config,
        transport: st.config.transport,
        timeoutMs: st.config.timeoutMs ?? defaultTimeoutMs,
      });
      // 工具级策略：enabled=false（或不在白名单里）的工具不注册成 Capability
      if (!resolveToolPolicy(st.config, tool.name, tool.annotations ?? {}).enabled) continue;
      try {
        registerCapability(def.id, def);
        st.registered.push(def.id);
      } catch (err) {
        log(`注册 ${def.id} 失败: ${err?.message ?? err}`);
      }
    }
  }

  async function closeQuiet(st) {
    const client = st.client;
    st.client = null;
    st.transport = null;
    if (client) {
      try {
        await client.close();
      } catch {
        /* ignore */
      }
    }
  }

  async function refreshToolsInternal(st) {
    if (!st.client) throw new Error(`MCP_SERVER_DISCONNECTED:${st.config.id}`);
    const res = await st.client.listTools(undefined, { timeout: st.config.timeoutMs ?? defaultTimeoutMs });
    st.tools = Array.isArray(res?.tools) ? res.tools : [];
    registerServerTools(st);
    return st.tools;
  }

  async function connect(id) {
    const st = serverOf(id);
    if (closed) throw new Error('MCP_CLIENT_CLOSED');
    if (!st.enabled) throw new Error(`MCP_SERVER_DISABLED:${id}`);
    if (st.client && st.status === 'connected') return st;
    if (st.connecting) return st.connecting;

    st.connecting = (async () => {
      await closeQuiet(st);
      st.status = 'connecting';
      st.error = null;
      try {
        const transport = buildTransport(st.config);
        const client = new Client({ name: 'agent-toolkit', version: '0.3.0' }, { capabilities: {} });
        client.onclose = () => {
          if (st.client === client) {
            st.client = null;
            st.status = st.enabled ? 'disconnected' : 'disabled';
            unregisterServerTools(st);
          }
        };
        client.onerror = (err) => {
          st.error = String(err?.message ?? err);
          log(`[${id}] 连接错误: ${st.error}`);
        };
        await client.connect(transport, { timeout: st.config.timeoutMs ?? defaultTimeoutMs });
        st.client = client;
        st.transport = transport;
        st.status = 'connected';
        st.lastConnectedAt = new Date().toISOString();
        await refreshToolsInternal(st);
        log(`[${id}] 已连接（${st.config.transport}），工具 ${st.tools.length} 个`);
        return st;
      } catch (err) {
        st.status = 'error';
        st.error = String(err?.message ?? err);
        await closeQuiet(st);
        log(`[${id}] 连接失败: ${st.error}`);
        throw err;
      } finally {
        st.connecting = null;
      }
    })();
    return st.connecting;
  }

  async function disconnect(id) {
    const st = serverOf(id);
    await closeQuiet(st);
    unregisterServerTools(st);
    st.status = st.enabled ? 'disconnected' : 'disabled';
    return st;
  }

  async function setEnabled(id, enabled) {
    const st = serverOf(id);
    if (enabled) {
      st.enabled = true;
      st.status = st.client ? 'connected' : 'disconnected';
      await connect(id);
      return true;
    }
    st.enabled = false;
    await closeQuiet(st);
    unregisterServerTools(st);
    st.status = 'disabled';
    return false;
  }

  async function refreshTools(id) {
    const st = serverOf(id);
    if (!st.enabled) throw new Error(`MCP_SERVER_DISABLED:${id}`);
    if (!st.client) await connect(id);
    return refreshToolsInternal(st);
  }

  async function callTool(id, toolName, args = {}, callOptions = {}) {
    if (closed) throw new Error('MCP_CLIENT_CLOSED');
    const st = serverOf(id);
    if (!st.enabled) throw new Error(`MCP_SERVER_DISABLED:${id}`);
    // 懒连接 / 断线重连：只有 idempotent 或用户显式要求时才自动重连一次并重发
    if (!st.client || st.status !== 'connected') {
      await connect(id);
    }
    const timeout = Number.isFinite(callOptions.timeoutMs) && callOptions.timeoutMs > 0
      ? callOptions.timeoutMs
      : (st.config.timeoutMs ?? defaultTimeoutMs);
    const requestOptions = { timeout };
    if (callOptions.signal) requestOptions.signal = callOptions.signal;
    try {
      return await st.client.callTool(
        { name: toolName, arguments: args ?? {} },
        requestOptions,
      );
    } catch (error) {
      const msg = String(error?.message ?? error);
      const transportLike = error?.name === 'AbortError'
        || /timed out|timeout|closed|connection|ECONNRESET|ECONNREFUSED|EPIPE|fetch failed|socket|aborted/i.test(msg)
        || error?.code === -32001;
      if (transportLike && error?.name !== 'AbortError') {
        // 连接可能已经坏了：标记断开并清理，让下一次（幂等操作才允许）重新建连；
        // 非幂等操作的 OUTCOME_UNKNOWN 判定在 Provider 层做，这里不自动重发。
        try {
          await closeQuiet(st);
        } catch { /* ignore */ }
        st.status = 'disconnected';
        const wrapped = new Error(redactSecrets(msg));
        wrapped.transport = true;
        wrapped.code = error?.code;
        throw wrapped;
      }
      throw error;
    }
  }

  function status(id) {
    if (id !== undefined) {
      const st = serverOf(id);
      return {
        ...sanitizeServer(st.config),
        status: st.status,
        toolCount: st.tools.length,
        tools: st.tools.map((t) => t.name),
        lastConnectedAt: st.lastConnectedAt,
        error: st.error,
      };
    }
    return {
      configFile: loaded.file,
      servers: [...states.values()].map((st) => ({
        ...sanitizeServer(st.config),
        status: st.status,
        toolCount: st.tools.length,
        tools: st.tools.map((t) => t.name),
        lastConnectedAt: st.lastConnectedAt,
        error: st.error,
      })),
    };
  }

  async function connectAll() {
    const results = [];
    for (const st of states.values()) {
      if (!st.enabled) {
        results.push({ id: st.config.id, status: 'disabled' });
        continue;
      }
      try {
        await connect(st.config.id);
        results.push({ id: st.config.id, status: 'connected', toolCount: st.tools.length });
      } catch (err) {
        results.push({ id: st.config.id, status: 'error', error: String(err?.message ?? err) });
      }
    }
    return results;
  }

  async function closeAll() {
    closed = true;
    for (const st of states.values()) {
      await closeQuiet(st);
      unregisterServerTools(st);
      st.status = 'disabled';
    }
  }

  const api = {
    configFile: loaded.file,
    serverIds: () => [...states.keys()],
    servers: () => [...states.values()].map((st) => ({
      ...sanitizeServer(st.config),
      status: st.status,
      toolCount: st.tools.length,
    })),
    connect,
    disconnect,
    setEnabled,
    refreshTools,
    callTool,
    status,
    connectAll,
    closeAll,
    listRegisteredCapabilities: () => [...states.values()].flatMap((st) => [...st.registered]),
    listTools: (id) => serverOf(id).tools,
  };
  // 进程默认 Manager：Provider 调用时从运行时取（Capability Contract 里不保存 manager 实例）
  setMcpManager(api);
  return api;
}
