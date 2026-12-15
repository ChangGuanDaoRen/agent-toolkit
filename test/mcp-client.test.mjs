// MCP Client 测试（官方 SDK 客户端 + 本地模拟 Server，不依赖真实外部服务）：
// stdio / Streamable HTTP 连接、工具发现与注册、调用、错误归一化、超时、取消、
// 断线重连、禁用、密钥脱敏、SSRF 防护、配置校验。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { createMcpClientManager } from '../src/mcp/client/index.mjs';
import { validateServers } from '../src/mcp/client/config.mjs';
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

test('stdio：连接、工具发现、注册成 mcp.<server>.<tool> 统一 Capability、调用', async () => {
  const mgr = makeManager([stdioServer('echo')]);
  const status = await mgr.connect('echo');
  assert.equal(status.status, 'connected');
  assert.deepEqual(mgr.listTools('echo').map((t) => t.name).sort(), ['echo', 'fail', 'note_write', 'slow']);

  // 远程工具进入统一 Registry，带完整合同字段
  const cap = registry.getExecutable('mcp.echo.echo');
  assert.equal(cap.id, 'mcp.echo.echo');
  assert.equal(cap.provider.type, 'mcp');
  assert.equal(cap.provider.server, 'echo');
  assert.equal(cap.provider.tool, 'echo');
  assert.ok(cap.effects.includes('network'));
  assert.ok(cap.effects.includes('external.read'));
  assert.equal(cap.idempotency, 'idempotent');
  assert.equal(cap.approval, 'none');

  // 写类远程工具：注解只作提示，默认更严格（approval=policy，idempotency=unknown）
  const write = registry.getExecutable('mcp.echo.note_write');
  assert.equal(write.approval, 'required');
  assert.equal(write.idempotency, 'unknown');
  assert.ok(write.effects.includes('external.write'));

  // 通过统一 invoke 调远程工具
  const res = await service.invokeCapability('mcp.echo.echo', { text: 'hi' });
  assert.equal(res.ok, true);
  assert.equal(res.provider, 'mcp');
  assert.equal(res.result.structuredContent.echo, 'hi');
  assert.match(res.result.content[0].text, /echo:hi/);

  // 直接 manager 调用也通
  const raw = await mgr.callTool('echo', 'echo', { text: 'raw' });
  assert.equal(raw.structuredContent.echo, 'raw');

  await mgr.closeAll();
  assert.equal(registry.hasCapability('mcp.echo.echo'), false, '关闭后远程能力应注销');
});

test('MCP 错误归一化：工具返回 isError 与工具抛异常都进统一 error', async () => {
  const mgr = makeManager([stdioServer('errsrv')]);
  await mgr.connect('errsrv');
  const failedNote = await service.invokeCapability('mcp.errsrv.note_write', { note: 'fail' }, { approved: true });
  assert.equal(failedNote.ok, false);
  assert.equal(failedNote.error.code, 'MCP_TOOL_ERROR');
  assert.match(failedNote.error.message, /note write failed/);

  const thrown = await service.invokeCapability('mcp.errsrv.fail', {});
  assert.equal(thrown.ok, false);
  assert.match(thrown.error.message, /fixture-boom|MCP/);
  await mgr.closeAll();
});

test('超时与取消：慢调用按 timeoutMs 失败；AbortSignal 中断等待', async () => {
  const mgr = makeManager([stdioServer('slow', { timeoutMs: 5000 })]);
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

  await mgr.setEnabled('off', false);
  assert.equal(mgr.status('off').status, 'disabled');
  assert.equal(registry.hasCapability('mcp.off.echo'), false);
  await assert.rejects(() => mgr.callTool('off', 'echo', { text: 'x' }), /MCP_SERVER_DISABLED/);
});

test('断线重连：disconnect 之后下一次调用自动重连并刷新工具', async () => {
  const mgr = makeManager([stdioServer('reconn')]);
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
});

test('Streamable HTTP：本机地址默认被 SSRF 拦截；allowPrivateNetwork 放开后连接并调用', async () => {
  const { child, port } = await startHttpFixture();
  try {
    const url = `http://127.0.0.1:${port}/mcp`;
    const blocked = makeManager([{ id: 'httpblocked', transport: 'http', url, enabled: true }]);
    await assert.rejects(() => blocked.connect('httpblocked'), /MCP_URL_BLOCKED|MCP_INSECURE_URL/);

    const httpsPublic = makeManager([{ id: 'pub', transport: 'http', url: 'https://mcp.example.com/mcp', enabled: false }]);
    assert.equal(httpsPublic.status('pub').status, 'disabled');
    assert.equal(JSON.stringify(httpsPublic.status()).includes('example.com'), true);

    const mgr = makeManager(
      [{ id: 'http', transport: 'http', url, enabled: true }],
      { allowPrivateNetwork: true },
    );
    await mgr.connect('http');
    assert.deepEqual(mgr.listTools('http').map((t) => t.name), ['ping_http']);
    const res = await service.invokeCapability('mcp.http.ping_http', { text: 'abc' });
    assert.equal(res.ok, true);
    assert.equal(res.result.structuredContent.pong, 'abc');
    await mgr.closeAll();
  } finally {
    child.kill();
  }
});
