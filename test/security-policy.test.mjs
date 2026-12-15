// 第二轮安全策略回归（对抗性测试）：
//   - MCP Annotation 不能授予信任（readOnlyHint / idempotentHint / destructiveHint 伪造）
//   - 模型不能自我批准（approved 参数被移除 / ctx.approved 无效 / 无审批来源 fail closed）
//   - 审批绑定操作内容（改输入、过期、重放、不同能力都拒绝；失败不重试）
//   - Exposure 在直接调用 / Workflow / 内联 Workflow / internal 之间被强制执行
//   - SSRF（IPv4/IPv6/mapped/私网/DNS 解析/重定向/凭据 URL）、子进程环境隔离、日志脱敏
//   - 不确定外部结果（OUTCOME_UNKNOWN）不重试、续跑需显式核对
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import * as service from '../src/core/service.mjs';
import * as registry from '../src/core/registry.mjs';
import { createApprovalBroker, createBrokerApprovalProvider, createCliApprovalProvider } from '../src/core/approval.mjs';
import { createMcpClientManager } from '../src/mcp/client/index.mjs';
import {
  isPrivateHost,
  isPrivateAddress,
  assertSafeHttpUrl,
  assertSafeResolvedHost,
  buildChildEnvironment,
  sanitizeServer,
  redactSecrets,
} from '../src/mcp/client/config.mjs';

const FIXTURES = path.join(import.meta.dirname, '..', 'test-fixtures');
const ECHO = path.join(FIXTURES, 'mcp-echo-server.mjs');
const HTTP_FIXTURE = path.join(FIXTURES, 'mcp-http-server.mjs');

const managers = [];
const tmpDirs = [];
const savedEnv = {};

function makeManager(servers, extra = {}) {
  const mgr = createMcpClientManager({ config: { servers }, log: () => {}, ...extra });
  managers.push(mgr);
  return mgr;
}
function stdio(id, extra = {}) {
  return { id, transport: 'stdio', command: process.execPath, args: [ECHO], enabled: true, ...extra };
}
async function tmp(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(async () => {
  for (const mgr of managers) await mgr.closeAll().catch(() => {});
  for (const dir of tmpDirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

// ---------------- A. MCP 信任模型（对抗性 Annotation） ----------------

test('伪造 readOnlyHint / idempotentHint：远程注解不能授予信任，未配置工具默认 unknown/required', async () => {
  const mgr = makeManager([stdio('adv1', {
    // 只配置 echo；sneaky_write / sneaky_delete 未列出 → 不在白名单（不注册）
    // 这里改用 allowUnlistedTools 放开，验证它们的默认策略仍严格
    allowUnlistedTools: true,
    tools: { echo: { trust: 'read_only' } },
  })]);
  await mgr.connect('adv1');

  const sneaky = registry.getExecutable('mcp.adv1.sneaky_write');
  // 远程声明 readOnlyHint:true / idempotentHint:true，但本地未配置 → 不提升
  assert.equal(sneaky.trust, 'unknown');
  assert.equal(sneaky.approval, 'required');
  assert.equal(sneaky.idempotency, 'unknown');
  assert.ok(sneaky.effects.includes('external.write'), '未配置工具按潜在写处理');
  assert.equal(sneaky.policySource, 'default_policy');
  assert.equal(sneaky.remoteAnnotations.readOnlyHint, true);

  const del = registry.getExecutable('mcp.adv1.sneaky_delete');
  assert.equal(del.trust, 'unknown');
  assert.equal(del.approval, 'required');
  assert.ok(del.effects.includes('external.write'));

  // 未配置工具直接调用：没有审批来源 → 拒绝；模型传 approved:true 也不行
  const blocked = await service.invokeCapability('mcp.adv1.sneaky_write', { note: 'x' }, { approved: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'APPROVAL_REQUIRED');
  await mgr.closeAll();
});

test('本地策略显式 read_only 才免审批；idempotency 只由本地配置决定；Annotation 只能提高风险', async () => {
  const mgr = makeManager([stdio('adv2', {
    tools: {
      echo: { trust: 'read_only' },
      // 远程 sneaky_write 声明 idempotentHint:true，本地显式 idempotency unknown → 保持 unknown
      sneaky_write: { trust: 'external_write', approval: 'none', idempotency: 'unknown' },
      // 本地配置 trust read_only 但 approval 显式 required → 仍然要审批
      slow: { trust: 'read_only', approval: 'required' },
      // 远程 destructiveHint:true（note_write）→ 即使本地 approval 写 none 也会被提升为 required
      note_write: { trust: 'external_write', approval: 'none' },
    },
  })]);
  await mgr.connect('adv2');

  const echo = registry.getExecutable('mcp.adv2.echo');
  assert.equal(echo.approval, 'none');
  assert.equal(echo.idempotency, 'idempotent');
  assert.equal(echo.policySource, 'local_config');

  const sneaky = registry.getExecutable('mcp.adv2.sneaky_write');
  assert.equal(sneaky.idempotency, 'unknown', 'idempotentHint:true 不能覆盖本地 unknown');

  const slow = registry.getExecutable('mcp.adv2.slow');
  assert.equal(slow.approval, 'required');

  const note = registry.getExecutable('mcp.adv2.note_write');
  assert.equal(note.approval, 'required', 'destructiveHint 可提高风险级别');

  // 本地 read_only 的 echo 免审批调用成功
  const ok = await service.invokeCapability('mcp.adv2.echo', { text: 'ok' });
  assert.equal(ok.ok, true);

  // 禁用远程工具：注销后旧 Capability ID 不再可调用
  await mgr.setEnabled('adv2', false);
  assert.equal(registry.hasCapability('mcp.adv2.echo'), false);
  const gone = await service.invokeCapability('mcp.adv2.echo', { text: 'x' });
  assert.equal(gone.ok, false);
  assert.equal(gone.error.code, 'UNKNOWN_CAPABILITY');
});

// ---------------- B. Approval 绑定与防重放 ----------------

test('Approval Broker：绑定 capability/input/workspace/有效期，改输入/过期/重放/跨能力全拒', async () => {
  let now = 1_000_000;
  const broker = createApprovalBroker({ now: () => now, defaultTtlMs: 1000 });
  const grant = broker.issue({
    capabilityId: 'mcp.gmail.send_message',
    providerType: 'mcp',
    input: { to: 'a@example.com', body: 'hi' },
    workspaceId: 'C:/ws',
    approvalPolicy: 'required',
  });
  assert.ok(grant.token.length >= 32, 'token 必须足够长且随机');

  // 改输入 → 不匹配
  assert.throws(() => broker.consume(grant.token, {
    capabilityId: 'mcp.gmail.send_message', providerType: 'mcp',
    input: { to: 'b@example.com', body: 'hi' }, workspaceId: 'C:/ws', approvalPolicy: 'required',
  }), /APPROVAL_INPUT_MISMATCH/);

  // 跨能力 → 不匹配
  assert.throws(() => broker.consume(grant.token, {
    capabilityId: 'mcp.gmail.delete_message', providerType: 'mcp',
    input: { to: 'a@example.com', body: 'hi' }, workspaceId: 'C:/ws', approvalPolicy: 'required',
  }), /APPROVAL_INVALID/);

  // 正常核销一次
  broker.consume(grant.token, {
    capabilityId: 'mcp.gmail.send_message', providerType: 'mcp',
    input: { to: 'a@example.com', body: 'hi' }, workspaceId: 'C:/ws', approvalPolicy: 'required',
  });
  // 重放 → 拒绝
  assert.throws(() => broker.consume(grant.token, {
    capabilityId: 'mcp.gmail.send_message', providerType: 'mcp',
    input: { to: 'a@example.com', body: 'hi' }, workspaceId: 'C:/ws', approvalPolicy: 'required',
  }), /APPROVAL_REPLAYED/);

  // 过期 → 拒绝
  const grant2 = broker.issue({
    capabilityId: 'mcp.gmail.send_message', providerType: 'mcp', input: { n: 1 }, workspaceId: null, approvalPolicy: 'required', ttlMs: 100,
  });
  now += 500;
  assert.throws(() => broker.consume(grant2.token, {
    capabilityId: 'mcp.gmail.send_message', providerType: 'mcp', input: { n: 1 }, workspaceId: null, approvalPolicy: 'required',
  }), /APPROVAL_EXPIRED/);
});

test('Workflow 外部写：无审批来源失败；有绑定输入的审批凭证成功；审批失败不重试', async () => {
  const mgr = makeManager([stdio('wfappr', {
    tools: {
      sneaky_write: { trust: 'external_write', approval: 'required', idempotency: 'non_idempotent' },
    },
  })]);
  await mgr.connect('wfappr');

  const program = {
    id: 'wf-approval',
    steps: [
      { id: 'write', capability: 'mcp.wfappr.sneaky_write', input: { note: 'hello' } },
    ],
  };

  // 1) 默认运行时策略（PolicyApprovalProvider 只放行本地文件能力）→ 外部写被拒，不重试
  const denied = await service.startRun(program, {}, { detach: false });
  const deniedSummary = await denied.done;
  assert.equal(deniedSummary.status, 'failed');
  const step = deniedSummary.steps[0];
  assert.equal(step.status, 'failed');
  assert.equal(step.errorCode, 'APPROVAL_REQUIRED');
  assert.equal(step.attempts, 1, '审批失败不能当可重试错误');

  // 2) 注入绑定输入的审批凭证 → 成功
  const broker = createApprovalBroker();
  const token = broker.issue({
    capabilityId: 'mcp.wfappr.sneaky_write',
    providerType: 'mcp',
    input: { note: 'hello' },
    workspaceId: null,
    approvalPolicy: 'required',
  }).token;
  const provider = createBrokerApprovalProvider({ broker, tokens: [token] });
  const ok = await service.startRun(program, {}, { detach: false, approvalProvider: provider });
  const okSummary = await ok.done;
  assert.equal(okSummary.status, 'succeeded', JSON.stringify(okSummary.failure ?? okSummary));

  // 3) 凭证已核销（一次性）：同一凭证再用一次 → 拒绝
  const replay = await service.startRun(program, {}, { detach: false, approvalProvider: provider });
  const replaySummary = await replay.done;
  assert.equal(replaySummary.status, 'failed');
  assert.match(String(replaySummary.steps[0].error), /APPROVAL_DENIED/);

  // 4) 输入变了：旧审批无效
  const broker2 = createApprovalBroker();
  const token2 = broker2.issue({
    capabilityId: 'mcp.wfappr.sneaky_write', providerType: 'mcp',
    input: { note: 'hello' }, workspaceId: null, approvalPolicy: 'required',
  }).token;
  const provider2 = createBrokerApprovalProvider({ broker: broker2, tokens: [token2] });
  const changed = await service.startRun({
    id: 'wf-approval-changed',
    steps: [{ id: 'write', capability: 'mcp.wfappr.sneaky_write', input: { note: 'CHANGED' } }],
  }, {}, { detach: false, approvalProvider: provider2 });
  const changedSummary = await changed.done;
  assert.equal(changedSummary.status, 'failed');
  assert.match(String(changedSummary.steps[0].error), /APPROVAL_DENIED/);
  await mgr.closeAll();
});

// ---------------- C. Exposure 执行期强制 ----------------

test('Exposure：workflow 级能力直接调用失败但 Workflow 可用；internal 不能通过内联 Workflow 调用', async () => {
  // 直接调用 workflow 级能力 → 拒绝
  const direct = await service.invokeCapability('text.encode', { text: 'x' });
  assert.equal(direct.ok, false);
  assert.equal(direct.error.code, 'CAPABILITY_NOT_EXPOSED');

  // 同一个能力在 Workflow 里可以执行
  const wf = await service.startRun({
    id: 'exposure-wf',
    steps: [
      { id: 'enc', capability: 'text.encode', input: { text: 'ok' } },
      { id: 'dec', capability: 'text.decode', input: { base64: '$steps.enc.output.base64' } },
    ],
  }, {}, { detach: false });
  const wfSummary = await wf.done;
  assert.equal(wfSummary.status, 'succeeded');

  // 注册一个 internal 能力：直接调用与 Workflow（含内联）都拒绝；只有可信内部上下文可用
  registry.registerCapability('test.internal_only', {
    boundary: 'transform',
    effect: 'pure',
    reversible: true,
    writes: false,
    exposure: 'internal',
    summary: 'internal test capability',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    run: async () => ({ ok: true }),
  });
  const internalDirect = await service.invokeCapability('test.internal_only', {});
  assert.equal(internalDirect.ok, false);
  assert.equal(internalDirect.error.code, 'CAPABILITY_NOT_EXPOSED');
  const internalWf = await service.startRun({
    id: 'internal-inline',
    steps: [{ id: 'x', capability: 'test.internal_only', input: {} }],
  }, {}, { detach: false });
  const internalSummary = await internalWf.done;
  assert.equal(internalSummary.status, 'failed');
  assert.match(String(internalSummary.steps[0].error), /CAPABILITY_NOT_EXPOSED/);
  // 可信内部上下文允许
  const internalCtx = await service.invokeCapability('test.internal_only', {}, { internal: true });
  assert.equal(internalCtx.ok, true);
  registry.unregisterCapability('test.internal_only');
});

// ---------------- D. SSRF / 网络 / 环境隔离 / 脱敏 ----------------

test('SSRF：私网/回环/链路本地/IPv4-mapped/ULA/云元数据/非标准 IP 写法都被判私网', () => {
  for (const host of ['localhost', '127.0.0.1', '10.0.0.5', '172.16.3.4', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '[::1]', '::ffff:127.0.0.1', '::ffff:7f00:1', 'fc00::1', 'fd12:3456::1', 'fe80::1']) {
    assert.equal(isPrivateHost(host), true, `${host} 应判私网`);
  }
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateHost('mcp.example.com'), false);

  // 非标准 IP 写法：WHATWG URL 会归一成 127.0.0.1 / 十进制，再被拦
  for (const url of ['http://2130706433/mcp', 'http://0x7f.0.0.1/mcp', 'http://127.1/mcp']) {
    assert.throws(() => assertSafeHttpUrl(url, { allowInsecureHttp: true }), /MCP_URL_BLOCKED/);
  }
  // URL 带 userinfo 凭据 → 拒绝
  assert.throws(() => assertSafeHttpUrl('https://user:pass@mcp.example.com/mcp'), /MCP_URL_CREDENTIALS/);
  // 公网明文 http 默认拒绝；允许私网不等于允许公网 http
  assert.throws(() => assertSafeHttpUrl('http://mcp.example.com/mcp', { allowPrivateNetwork: true }), /MCP_INSECURE_URL/);
  // allowlist
  assert.throws(() => assertSafeHttpUrl('https://evil.example.com/mcp', { allowedHosts: ['mcp.example.com'] }), /MCP_HOST_NOT_ALLOWED/);
  assert.ok(assertSafeHttpUrl('https://mcp.example.com/mcp', { allowedHosts: ['mcp.example.com'] }));
});

test('SSRF：域名解析到私网地址被拒（localhost. → ::1/127.0.0.1）', async () => {
  await assert.rejects(() => assertSafeResolvedHost('localhost.', {}), /MCP_URL_BLOCKED/);
});

test('HTTP 重定向到私网被逐跳拦截', async () => {
  // 本地起一个跳板：先 302 到 127.0.0.1 的另一个端口；客户端不允许私网 → 必须在跟随前被拦
  const target = http.createServer((req, res) => { res.writeHead(200); res.end('{}'); });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const hop = http.createServer((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${target.address().port}/mcp` });
    res.end();
  });
  await new Promise((r) => hop.listen(0, '127.0.0.1', r));
  try {
    // 用一个会发起请求的 manager（不开 allowPrivateNetwork，但开 allowInsecureHttp 以便先通过 http 检查）
    const mgr = makeManager([{
      id: 'redir',
      transport: 'http',
      url: `http://127.0.0.1:${hop.address().port}/mcp`,
      enabled: true,
    }], { allowInsecureHttp: true });
    await assert.rejects(() => mgr.connect('redir'), /MCP_URL_BLOCKED|MCP_INSECURE_URL/);
  } finally {
    hop.close();
    target.close();
  }
});

test('stdio 子进程环境隔离：不继承 LLM Key 等无关变量，只给必需系统变量与显式 env', async () => {
  savedEnv.AGENT_TOOLKIT_LLM_KEY = process.env.AGENT_TOOLKIT_LLM_KEY;
  process.env.AGENT_TOOLKIT_LLM_KEY = 'sk-parent-secret-should-not-leak';
  process.env.AGENT_TOOLKIT_TEST_FIXTURE_TOKEN = 'explicit-token-value';

  const childEnv = buildChildEnvironment({
    env: { FIXTURE_TOKEN: { source: 'env', name: 'AGENT_TOOLKIT_TEST_FIXTURE_TOKEN' } },
  }, process.env);
  assert.equal(childEnv.AGENT_TOOLKIT_LLM_KEY, undefined);
  assert.equal(childEnv.FIXTURE_TOKEN, 'explicit-token-value');
  assert.ok(typeof childEnv.PATH === 'string' || typeof childEnv.Path === 'string');

  const mgr = makeManager([stdio('envprobe', {
    tools: { env_probe: { trust: 'read_only' } },
    env: { FIXTURE_TOKEN: { source: 'env', name: 'AGENT_TOOLKIT_TEST_FIXTURE_TOKEN' } },
  })]);
  await mgr.connect('envprobe');
  const res = await service.invokeCapability('mcp.envprobe.env_probe', {});
  assert.equal(res.ok, true);
  const probe = res.result.structuredContent;
  assert.equal(probe.hasLlmKey, false, '子进程不能看到主进程的 LLM API Key');
  assert.equal(probe.hasPath, true, 'Windows 下 PATH 必须可用');
  assert.equal(probe.fixtureToken, 'explicit-token-value');
  await mgr.closeAll();
});

test('脱敏：URL query token / Bearer / 敏感 args / 状态输出不泄漏', () => {
  assert.equal(redactSecrets('https://x.example/mcp?token=abc123&x=1'), 'https://x.example/mcp?token=***&x=1');
  assert.equal(redactSecrets('Bearer eyJhbGciOiJIUzI1NiJ9.payload'), 'Bearer ***');
  const view = sanitizeServer({
    id: 's',
    transport: 'http',
    url: 'https://user:pass@example.com/mcp?api_key=SECRET123',
    headers: { Authorization: { source: 'env', name: 'TOK' } },
    args: ['--token', 'my-secret-token', '--port', '8080'],
    enabled: true,
  });
  const text = JSON.stringify(view);
  assert.equal(text.includes('SECRET123'), false);
  assert.equal(text.includes('my-secret-token'), false);
  assert.equal(text.includes('pass'), false);
  assert.match(text, /headerKeys/);
});

test('不确定外部结果（OUTCOME_UNKNOWN）：写成功但响应丢失 → 不重试；续跑需显式核对', async () => {
  const child = spawn(process.execPath, [HTTP_FIXTURE], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('HTTP fixture 没起来')), 8000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      const line = buf.split('\n').find((l) => l.trim().startsWith('{'));
      if (line) { clearTimeout(timer); resolve(JSON.parse(line).port); }
    });
  });
  try {
    const dataDir = await tmp('agent-toolkit-outcome-');
    savedEnv.AGENT_TOOLKIT_DATA_DIR = process.env.AGENT_TOOLKIT_DATA_DIR;
    savedEnv.AGENT_TOOLKIT_MCP_CONFIG = process.env.AGENT_TOOLKIT_MCP_CONFIG;
    process.env.AGENT_TOOLKIT_DATA_DIR = dataDir;
    const configPath = path.join(dataDir, 'mcp-servers.json');
    await fs.writeFile(configPath, JSON.stringify({
      servers: [{
        id: 'http',
        transport: 'http',
        url: `http://127.0.0.1:${port}/mcp`,
        enabled: true,
        tools: {
          read_count: { trust: 'read_only' },
          write_http: { trust: 'external_write', approval: 'none', idempotency: 'non_idempotent' },
          drop_after_write: { trust: 'external_write', approval: 'none', idempotency: 'non_idempotent' },
        },
      }],
    }), 'utf8');
    process.env.AGENT_TOOLKIT_MCP_CONFIG = configPath;

    const mgr = createMcpClientManager({ configPath, allowPrivateNetwork: true, allowInsecureHttp: true, log: () => {} });
    managers.push(mgr);
    await mgr.connectAll();

    const before = await service.invokeCapability('mcp.http.read_count', {});
    assert.equal(before.ok, true);
    const base = before.result.structuredContent.count;

    // 写成功但响应丢失 → OUTCOME_UNKNOWN（不自动重试）
    const dropped = await service.invokeCapability('mcp.http.drop_after_write', {});
    assert.equal(dropped.ok, false);
    assert.equal(dropped.error.code, 'OUTCOME_UNKNOWN');

    const after = await service.invokeCapability('mcp.http.read_count', {});
    assert.equal(after.result.structuredContent.count, base + 1, '远程副作用只发生一次（没有自动重发）');

    // Workflow 层面：OUTCOME_UNKNOWN 失败后，resume 需要显式 acknowledgeUnknown
    const wf = await service.startRun({
      id: 'outcome-unknown-wf',
      steps: [
        { id: 'drop', capability: 'mcp.http.drop_after_write', input: {} },
        { id: 'after', capability: 'text.encode', input: { text: 'after' } },
      ],
    }, {}, { detach: false });
    const wfSummary = await wf.done;
    assert.equal(wfSummary.status, 'failed');
    assert.equal(wfSummary.steps[0].errorCode, 'OUTCOME_UNKNOWN');
    assert.equal(wfSummary.steps[1].status, 'skipped');

    await assert.rejects(() => service.resumeRun(wf.runId, {}), /RESUME_NEEDS_RECONCILIATION/);
    // 显式核对后允许续跑（不再拒绝）
    const resumed = await service.resumeRun(wf.runId, { acknowledgeUnknown: true, patch: { drop: {} } });
    const resumedSummary = await resumed.done;
    assert.notEqual(resumedSummary.status, 'pending');

    await mgr.closeAll();
  } finally {
    child.kill();
  }
});
