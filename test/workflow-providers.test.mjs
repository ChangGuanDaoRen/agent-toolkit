// 跨 Provider 的 Workflow 集成测试（本地模拟 LLM 与 MCP，不依赖真实外部服务）：
//   native → llm → mcp → native
// 验证：正常跑通、中间失败保留成功步骤、续跑不重跑已成功步骤、非幂等外部操作不自动重试。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import * as service from '../src/core/service.mjs';
import { createMcpClientManager } from '../src/mcp/client/index.mjs';
import { invokeCapability } from '../src/providers/invoke.mjs';

const ECHO = path.join(import.meta.dirname, '..', 'test-fixtures', 'mcp-echo-server.mjs');
let root;
let llmServer;
let llmPort;
let llmCalls = 0;
let manager;
const savedEnv = {};

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-toolkit-providers-'));
  const emptyConfig = path.join(root, 'config.json');
  await fs.writeFile(emptyConfig, '{}', 'utf8');

  llmServer = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    llmCalls += 1;
    const payload = JSON.parse(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: payload.model ?? 'fake-model',
      choices: [{ message: { content: 'LLM 成稿：跨 Provider 测试' } }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    }));
  });
  await new Promise((resolve) => llmServer.listen(0, '127.0.0.1', resolve));
  llmPort = llmServer.address().port;

  // 写入 MCP 配置：detached Worker 进程会自己读这份配置、重建 MCP Client 连接
  const mcpConfigPath = path.join(root, 'mcp-servers.json');
  await fs.writeFile(mcpConfigPath, JSON.stringify({
    servers: [{
      id: 'echo',
      transport: 'stdio',
      command: process.execPath,
      args: [ECHO],
      enabled: true,
      tools: {
        echo: { trust: 'read_only' },
        sneaky_write: { trust: 'external_write', approval: 'none', idempotency: 'non_idempotent' },
      },
    }],
  }), 'utf8');

  for (const key of ['AGENT_TOOLKIT_DATA_DIR', 'AGENT_TOOLKIT_CONFIG', 'AGENT_TOOLKIT_MCP_CONFIG', 'AGENT_TOOLKIT_LLM_URL', 'AGENT_TOOLKIT_LLM_KEY', 'AGENT_TOOLKIT_LLM_MODEL', 'AGENT_TOOLKIT_WORKSHOP_DIR', 'AGENT_TOOLKIT_WORKSPACE_DIR']) {
    savedEnv[key] = process.env[key];
  }
  Object.assign(process.env, {
    AGENT_TOOLKIT_DATA_DIR: path.join(root, 'data'),
    AGENT_TOOLKIT_CONFIG: emptyConfig,
    AGENT_TOOLKIT_MCP_CONFIG: mcpConfigPath,
    AGENT_TOOLKIT_LLM_URL: `http://127.0.0.1:${llmPort}/v1/chat/completions`,
    AGENT_TOOLKIT_LLM_KEY: 'test-key',
    AGENT_TOOLKIT_LLM_MODEL: 'fake-model',
  });
  delete process.env.AGENT_TOOLKIT_WORKSHOP_DIR;
  delete process.env.AGENT_TOOLKIT_WORKSPACE_DIR;
  delete process.env.MY_WORKSHOP_CONFIG;

  manager = createMcpClientManager({ configPath: mcpConfigPath, log: () => {} });
  await manager.connect('echo');
});

after(async () => {
  if (manager) await manager.closeAll().catch(() => {});
  if (llmServer) await new Promise((resolve) => llmServer.close(resolve));
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (root) await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

test('跨 Provider Workflow：native → llm → mcp → native 全部经统一 invoke', async () => {
  const before = llmCalls;
  const program = {
    id: 'cross-provider',
    steps: [
      { id: 'enc', capability: 'text.encode', input: { text: 'hello' } },
      { id: 'dec', capability: 'decode-text', input: { base64: '$steps.enc.output.base64' } },
      { id: 'draft', capability: 'generation.draft', input: { materials: '$steps.dec.output.text', maxChars: 200 } },
      { id: 'echo', capability: 'mcp.echo.echo', input: { text: '$steps.draft.output.text' } },
      { id: 'final', capability: 'text.encode', input: { text: '$steps.echo.output.structuredContent.echo' } },
    ],
  };
  const { runId, done } = await service.startRun(program, {});
  const summary = await done;
  assert.equal(summary.status, 'succeeded', JSON.stringify(summary.failure ?? summary));
  assert.equal(llmCalls - before, 1, 'LLM 只调一次');

  const result = await service.getResult(runId);
  assert.equal(Buffer.from(result.output.base64, 'base64').toString('utf8'), 'LLM 成稿：跨 Provider 测试');

  const inspect = await service.inspectRun(runId);
  assert.equal(inspect.state, 'succeeded');
  assert.equal(inspect.summary.steps.length, 5);
  for (const step of inspect.summary.steps) assert.equal(step.status, 'succeeded', `${step.id} 应成功`);

  // 统一 invoke 自己也能单独走 mcp provider
  const single = await invokeCapability('mcp.echo.echo', { text: 'solo' });
  assert.equal(single.ok, true);
  assert.equal(single.provider, 'mcp');
});

test('中间失败 → 保留已成功步骤；非幂等外部操作不重试；续跑不重跑已成功的 LLM 步骤', async () => {
  const before = llmCalls;
  const program = {
    id: 'cross-fail',
    steps: [
      { id: 'enc', capability: 'text.encode', input: { text: 'start' } },
      { id: 'draft', capability: 'generation.draft', input: { materials: '$steps.enc.output.base64', maxChars: 200 } },
      { id: 'nwrite', capability: 'mcp.echo.sneaky_write', input: { note: 'fail' } },
      { id: 'after', capability: 'text.encode', input: { text: 'after' } },
    ],
  };
  const { runId, done } = await service.startRun(program, {});
  const failed = await done;
  assert.equal(failed.status, 'failed');
  assert.equal(llmCalls - before, 1);

  const failedInspect = await service.inspectRun(runId);
  const byId = Object.fromEntries(failedInspect.summary.steps.map((s) => [s.id, s]));
  assert.equal(byId.enc.status, 'succeeded');
  assert.equal(byId.draft.status, 'succeeded');
  assert.equal(byId.nwrite.status, 'failed');
  assert.equal(byId.after.status, 'skipped');
  // note_write 是 unknown 幂等性：失败后不得自动重试（fixture 服务端成功/失败计数会告诉我们是第几次）
  assert.match(String(byId.nwrite.error), /note write failed after 1/, '失败后不应自动重试');

  // 续跑：把失败那步的输入 patch 成能成功的值；已成功的步骤（含 LLM）不重跑
  const resumed = await service.resumeRun(runId, { patch: { nwrite: { note: 'ok' } } });
  const nextSummary = await resumed.done;
  assert.equal(nextSummary.status, 'succeeded', JSON.stringify(nextSummary.failure ?? nextSummary));
  assert.equal(llmCalls - before, 1, '续跑不能再调一次 LLM');
  const nextResult = await service.getResult(resumed.runId);
  assert.equal(Buffer.from(nextResult.output.base64, 'base64').toString('utf8'), 'after');
});
