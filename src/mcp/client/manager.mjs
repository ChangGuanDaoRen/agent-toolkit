// MCP Client Manager：通过官方 SDK 连接外部 MCP Server（stdio / Streamable HTTP），
// 把远程工具注册成 `mcp.<server>.<tool>` 的统一 Capability，并负责生命周期、超时/取消、
// 断线重连、工具刷新、禁用与密钥脱敏。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { registerCapability, unregisterCapability } from '../../core/registry.mjs';
import { buildMcpCapability } from '../../providers/mcp.mjs';
import {
  loadMcpConfig,
  resolveServerSecrets,
  sanitizeServer,
  assertSafeHttpUrl,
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

function makeFetchGuard(allowPrivateNetwork) {
  return async function guardedFetch(input, init = {}) {
    const first = String(input);
    assertSafeHttpUrl(first, { allowPrivateNetwork });
    const res = await fetch(first, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (loc) {
        const next = new URL(loc, first).href;
        // 重定向目标同样做 SSRF 检查（不跟随到本机/私网）
        assertSafeHttpUrl(next, { allowPrivateNetwork });
        return fetch(next, { ...init, redirect: 'manual' });
      }
    }
    return res;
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

  function buildEnv(server) {
    const { env } = resolveServerSecrets(server);
    return env;
  }

  function buildTransport(server) {
    const secrets = resolveServerSecrets(server);
    if (server.transport === 'stdio') {
      const env = { ...secrets.env };
      return new StdioClientTransport({
        command: server.command,
        args: Array.isArray(server.args) ? [...server.args] : [],
        cwd: server.cwd ? path.resolve(server.cwd) : undefined,
        env: Object.keys(env).length ? env : undefined,
        stderr: server.stderr === 'inherit' ? 'inherit' : 'pipe',
      });
    }
    const url = assertSafeHttpUrl(server.url, { allowPrivateNetwork });
    const headers = { ...secrets.headers };
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers },
      redirectPolicy: 'same-origin',
      fetch: makeFetchGuard(allowPrivateNetwork),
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
        manager: api,
        transport: st.config.transport,
        timeoutMs: st.config.timeoutMs ?? defaultTimeoutMs,
      });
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
        const client = new Client({ name: 'agent-toolkit', version: '0.2.0' }, { capabilities: {} });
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
    return st.client.callTool(
      { name: toolName, arguments: args ?? {} },
      undefined,
      requestOptions,
    );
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
  return api;
}
