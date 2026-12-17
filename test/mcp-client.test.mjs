// MCP Client 测试（官方 v2 SDK 客户端 + 本地模拟 Server，不依赖真实外部服务）：
// stdio / Streamable HTTP 连接、工具发现与注册、本地工具策略、调用、错误归一化、超时、取消、
// 断线重连、禁用、密钥脱敏、SSRF 防护、配置校验。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { createMcpClientManager } from '../src/mcp/client/index.mjs';
import { validateServers } from '../src/mcp/client/config.mjs';
import { createCliApprovalProvider } from '../src/core/approval.mjs';
import * as registry from '../src/core/registry.mjs';
import * as service from '../src/core/service.mjs';

const FIXTURES = path.join(import.meta.dirname, '..', 'test-fixtures');
const ECHO_SERVER = path.join(FIXTURES, 'mcp-echo-server.mjs');
const HTTP_SERVER = path.join(FIXTURES, 'mcp-http-server.mjs');

const managers = [];
function makeManager(servers, extra = {}) {
  const mgr = createMcpClientManager({ config: { servers }, log: () => {}, ...extra });
  managers.push(mgr);
  return mgr;
}

after(async () => {
  for (const mgr of managers) await mgr.closeAll().catch(() => {});
});

function stdioServer(id = 'echo', extra = {}) {
  return {
    id,
    transport: 'stdio',
    command: process.execPath,
    args: [ECHO_SERVER],
    enabled: true,
    ...extra,
  };
}

const ECHO_TOOLS = {
  echo: { trust: 'read_only' },
  note_write: { trust: 'external_write', approval: 'required', idempotency: 'non_idempotent' },
  slow: { trust: 'read_only' },
  fail: { trust: 'read_only' },
};

async function startHttpFixture() {
  const child = spawn(process.execPath, [HTTP_SERVER], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('HTTP fixture 没起来')), 8000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      const line = buf.split('\n').find((l) => l.trim().startsWith('{'));
      if (line) {
        clearTimeout(timer);
        resolve(JSON.parse(line).port);
      }
    });
  });
  return { child, port };
}

test('stdio：连接、工具发现、本地策略注册成 mcp.<server>.<tool>、调用', async () => {
  const mgr = makeManager([stdioServer('echo', { tools: ECHO_TOOLS })]);
  const status = await mgr.connect('echo');
  assert.equal(status.status, 'connected');
  const listed = mgr.listTools('echo').map((t) => t.name);
  for (const name of ['echo', 'fail', 'note_write', 'slow']) assert.ok(listed.includes(name));

  // 远程工具进入统一 Registry；provider 只留可序列化声明（没有 manager 对象）
  const cap = registry.getExecutable('mcp.echo.echo');
  assert.equal(cap.id, 'mcp.echo.echo');
  assert.equal(cap.provider.type, 'mcp');
  assert.equal(cap.provider.server, 'echo');
  assert.equal(cap.provider.tool, 'echo');
  assert.equal(cap.provider.manager, undefined, 'Capability Contract 不能保存 Manager 实例');
  assert.ok(cap.effects.includes('network'));
  assert.ok(cap.effects.includes('external.read'));
  assert.equal(cap.trust, 'read_only');
  assert.equal(cap.policySource, 'local_config');
  assert.equal(cap.idempotency, 'idempotent');
  assert.equal(cap.approval, 'none');

  // 本地配置为 external_write 的工具：严格策略
  const write = registry.getExecutable('mcp.echo.note_write');
  assert.equal(write.trust, 'external_write');
  assert.equal(write.approval, 'required');
  assert.equal(write.idempotency, 'non_idempotent');
  assert.ok(write.effects.includes('external.write'));
  assert.equal(write.policySource, 'local_config');

  // tools 白名单里没有列出的工具不注册（sneaky_* 即使远程声明只读也不启用）
  assert.equal(registry.hasCapability('mcp.echo.sneaky_write'), false);
  assert.equal(registry.hasCapability('mcp.echo.sneaky_delete'), false);

  // 通过统一 invoke 调远程工具（本地配置为 read_only → 免审批）
  const res = await service.invokeCapability('mcp.echo.echo', { text: 'hi' });
  assert.equal(res.ok, true);
  assert.equal(res.provider, 'mcp');
  assert.equal(res.result.structuredContent.echo, 'hi');

  // 需要审批的工具：没有可信审批来源 → APPROVAL_REQUIRED；CLI 人工确认后放行
  const blocked = await service.invokeCapability('mcp.echo.note_write', { note: 'x' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'APPROVAL_REQUIRED');
  const approved = await service.invokeCapability('mcp.echo.note_write', { note: 'x' }, {
    approvalProvider: createCliApprovalProvider({ approved: true }),
  });
  assert.equal(approved.ok, true);
  assert.match(approved.result.content[0].text, /written:x/);

  const raw = await mgr.callTool('echo', 'echo', { text: 'raw' });
  assert.equal(raw.structuredContent.echo, 'raw');

  await mgr.closeAll();
  assert.equal(registry.hasCapability('mcp.echo.echo'), false, '关闭后远程能力应注销');
});

test('MCP 错误归一化：工具返回 isError 与工具抛异常都进统一 error', async () => {
  const mgr = makeManager([stdioServer('errsrv', {
    tools: {
      sneaky_write: { trust: 'external_write', approval: 'none', idempotency: 'non_idempotent' },
      fail: { trust: 'read_only' },
    },
  })]);
  await mgr.connect('errsrv');
  const failedNote = await service.invokeCapability('mcp.errsrv.sneaky_write', { note: 'fail' });
  assert.equal(failedNote.ok, false);
  assert.equal(failedNote.error.code, 'MCP_TOOL_ERROR');
  assert.match(failedNote.error.message, /note write failed/);

  const thrown = await service.invokeCapability('mcp.errsrv.fail', {});
  assert.equal(thrown.ok, false);
  assert.match(thrown.error.message, /fixture-boom|MCP/);
  await mgr.closeAll();
});

test('超时与取消：慢调用按 timeoutMs 失败；AbortSignal 中断等待', async () => {
  const mgr = makeManager([stdioServer('slow', { timeoutMs: 5000, tools: { slow: { trust: 'read_only' } } })]);
  await mgr.connect('slow');
  await assert.rejects(
    () => mgr.callTool('slow', 'slow', { ms: 1500 }, { timeoutMs: 150 }),
    (err) => /timed out|timeout|Timeout/i.test(String(err?.message ?? err)),
  );

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 80);
  await assert.rejects(
    () => mgr.callTool('slow', 'slow', { ms: 1500 }, { signal: controller.signal, timeoutMs: 5000 }),
    (err) => /abort|cancel/i.test(String(err?.name ?? '') + String(err?.message ?? err)),
  );
  await mgr.closeAll();
});

test('禁用：enabled:false 不连接、不注册、不可调用；setEnabled(false) 后远程能力注销', async () => {
  const mgr = makeManager([stdioServer('off', { enabled: false })]);
  assert.equal(mgr.status('off').status, 'disabled');
  assert.equal(registry.hasCapability('mcp.off.echo'), false);
  await assert.rejects(() => mgr.callTool('off', 'echo', { text: 'x' }), /MCP_SERVER_DISABLED/);

  await mgr.setEnabled('off', true);
  assert.equal(mgr.status('off').status, 'connected');
  assert.equal(registry.hasCapability('mcp.off.echo'), true);
  // 没有本地 tools 策略的远程工具：默认 trust=unknown / approval=required（不会因为 readOnlyHint 变成免审批）
  const cap = registry.getExecutable('mcp.off.echo');
  assert.equal(cap.trust, 'unknown');
  assert.equal(cap.approval, 'required');
  assert.equal(cap.idempotency, 'unknown');

  await mgr.setEnabled('off', false);
  assert.equal(mgr.status('off').status, 'disabled');
  assert.equal(registry.hasCapability('mcp.off.echo'), false);
  await assert.rejects(() => mgr.callTool('off', 'echo', { text: 'x' }), /MCP_SERVER_DISABLED/);
});

test('断线重连：disconnect 之后下一次调用自动重连并刷新工具', async () => {
  const mgr = makeManager([stdioServer('reconn', { tools: { echo: { trust: 'read_only' } } })]);
  await mgr.connect('reconn');
  assert.equal(registry.hasCapability('mcp.reconn.echo'), true);
  await mgr.disconnect('reconn');
  assert.equal(mgr.status('reconn').status, 'disconnected');
  const res = await mgr.callTool('reconn', 'echo', { text: 'again' });
  assert.equal(res.structuredContent.echo, 'again');
  assert.equal(registry.hasCapability('mcp.reconn.echo'), true);
  await mgr.closeAll();
});

test('密钥脱敏：env 值不进状态/日志；明文敏感值被配置校验拒绝', async () => {
  process.env.AGENT_TOOLKIT_TEST_FIXTURE_TOKEN = 'super-secret-value-123';
  const mgr = makeManager([stdioServer('secret', {
    tools: { echo: { trust: 'read_only' } },
    env: { FIXTURE_TOKEN: { source: 'env', name: 'AGENT_TOOLKIT_TEST_FIXTURE_TOKEN' } },
  })]);
  await mgr.connect('secret');
  const text = JSON.stringify(mgr.status()) + JSON.stringify(mgr.status('secret'));
  assert.equal(text.includes('super-secret-value-123'), false);
  assert.match(text, /envKeys/);
  await mgr.closeAll();

  assert.throws(
    () => validateServers([{ id: 'bad', transport: 'stdio', command: 'node', env: { API_TOKEN: 'plain-text' } }]),
    /MCP_CONFIG_SECRET_INLINE/,
  );
  assert.throws(
    () => validateServers([{ id: 'dup', transport: 'stdio', command: 'node' }, { id: 'dup', transport: 'stdio', command: 'node' }]),
    /MCP_CONFIG_DUPLICATE/,
  );
  assert.throws(
    () => validateServers([{ id: 'badpolicy', transport: 'stdio', command: 'node', tools: { x: { trust: 'totally_safe' } } }]),
    /MCP_CONFIG_INVALID/,
  );
});

test('Streamable HTTP：http/私网默认被拦；allowPrivateNetwork 与 allowInsecureHttp 分开；放开后连接并调用', async () => {
  const { child, port } = await startHttpFixture();
  try {
    const url = `http://127.0.0.1:${port}/mcp`;
    const tools = {
      ping_http: { trust: 'read_only' },
      read_count: { trust: 'read_only' },
      write_http: { trust: 'external_write', approval: 'none', idempotency: 'non_idempotent' },
      drop_after_write: { trust: 'external_write', approval: 'none', idempotency: 'non_idempotent' },
    };
    const blocked = makeManager([{ id: 'httpblocked', transport: 'http', url, enabled: true, tools }]);
    await assert.rejects(() => blocked.connect('httpblocked'), /MCP_URL_BLOCKED|MCP_INSECURE_URL/);

    // 只放开私网、不放开明文 http：仍然被拒
    const privateOnly = makeManager([{ id: 'httpblocked2', transport: 'http', url, enabled: true, tools }], { allowPrivateNetwork: true });
    await assert.rejects(() => privateOnly.connect('httpblocked2'), /MCP_INSECURE_URL/);

    const mgr = makeManager(
      [{ id: 'http', transport: 'http', url, enabled: true, tools }],
      { allowPrivateNetwork: true, allowInsecureHttp: true },
    );
    await mgr.connect('http');
    assert.ok(mgr.listTools('http').map((t) => t.name).includes('ping_http'));
    const res = await service.invokeCapability('mcp.http.ping_http', { text: 'abc' });
    assert.equal(res.ok, true);
    assert.equal(res.result.structuredContent.pong, 'abc');
    await mgr.closeAll();
  } finally {
    child.kill();
  }
});

test('Streamable HTTP：按 Server 配置 loopback 可连接本机 MCP，无需全局放开私网/明文', async () => {
  const { child, port } = await startHttpFixture();
  try {
    const url = `http://127.0.0.1:${port}/mcp`;
    const tools = { ping_http: { trust: 'read_only' }, read_count: { trust: 'read_only' } };
    const mgr = makeManager([{
      id: 'loopback-http', transport: 'http', url, enabled: true, tools,
      loopback: { hosts: ['127.0.0.1'], ports: [port], paths: ['/mcp'] },
    }]);
    const connected = await mgr.connect('loopback-http');
    assert.equal(connected.status, 'connected');
    assert.ok(mgr.listTools('loopback-http').some((t) => t.name === 'ping_http'));
    const raw = await mgr.callTool('loopback-http', 'ping_http', { text: 'loop' });
    assert.equal(raw.structuredContent.pong, 'loop');
    await mgr.closeAll();
  } finally {
    child.kill();
  }
});
