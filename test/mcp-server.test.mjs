// MCP Server 测试：用官方 SDK Client 通过 stdio 连 src/mcp.mjs，
// 验证 capability_list / capability_get / capability_invoke、workflow_* 工具、旧工具兼容、错误结构。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const MCP_ENTRY = path.join(import.meta.dirname, '..', 'src', 'mcp.mjs');
let root;
let client;

function parsed(result) {
  if (result.structuredContent) return result.structuredContent;
  const text = result.content?.find((c) => c.type === 'text')?.text ?? '';
  return JSON.parse(text);
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-toolkit-mcp-server-'));
  const data = path.join(root, 'data');
  const programs = path.join(root, 'workflows');
  await fs.mkdir(path.join(programs, 'demo-encode'), { recursive: true });
  await fs.writeFile(path.join(programs, 'demo-encode', 'manifest.json'), JSON.stringify({ title: '编码示例' }), 'utf8');
  await fs.writeFile(path.join(programs, 'demo-encode', 'program.json'), JSON.stringify({
    steps: [
      { id: 'enc', capability: 'text.encode', input: { text: '$input.text' } },
      { id: 'dec', capability: 'decode-text', input: { base64: '$steps.enc.output.base64' } },
    ],
  }), 'utf8');

  const env = { ...process.env };
  delete env.MY_WORKSHOP_DATA_DIR;
  delete env.MY_WORKSHOP_PROGRAMS_DIR;
  delete env.MY_WORKSHOP_CONFIG;
  delete env.AGENT_TOOLKIT_CONFIG;
  Object.assign(env, {
    AGENT_TOOLKIT_DATA_DIR: data,
    AGENT_TOOLKIT_PROGRAMS_DIR: programs,
    AGENT_TOOLKIT_NO_MCP: '1',
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_ENTRY],
    env,
    stderr: 'pipe',
  });
  client = new Client({ name: 'sdk-test-client', version: '1.0.0' });
  await client.connect(transport);
});

after(async () => {
  if (client) await client.close().catch(() => {});
  if (root) await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

test('工具清单：旧工具全部保留 + capability_* 与 workflow_* 新工具', async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const legacy of ['list', 'validate_program', 'acceptance', 'run_program', 'run_inline', 'wait', 'resume', 'status', 'compare', 'stats', 'inspect', 'result', 'cancel', 'recover']) {
    assert.ok(names.includes(legacy), `旧工具 ${legacy} 应在清单里`);
  }
  for (const added of ['capability_list', 'capability_get', 'capability_invoke', 'workflow_list', 'workflow_validate', 'workflow_run', 'workflow_wait', 'workflow_status', 'workflow_inspect', 'workflow_result', 'workflow_resume', 'workflow_cancel', 'workflow_recover', 'workflow_compare', 'workflow_stats']) {
    assert.ok(names.includes(added), `新工具 ${added} 应在清单里`);
  }
});

test('capability_list / capability_get：统一模型 + 默认只列 direct，includeWorkflow 放开', async () => {
  const direct = parsed(await client.callTool({ name: 'capability_list', arguments: {} }));
  const ids = direct.capabilities.map((c) => c.id);
  assert.ok(ids.includes('generation.draft'));
  assert.ok(ids.includes('filesystem.read_file'));
  assert.equal(ids.includes('text.encode'), false, 'workflow 级能力默认不出现在直接清单');

  const full = parsed(await client.callTool({ name: 'capability_list', arguments: { includeWorkflow: true, detail: 'full' } }));
  assert.ok(full.capabilities.some((c) => c.id === 'text.encode' && c.exposure === 'workflow'));

  const byProvider = parsed(await client.callTool({ name: 'capability_list', arguments: { provider: 'llm', includeWorkflow: true } }));
  assert.deepEqual(byProvider.capabilities.map((c) => c.id).sort(), ['generation.animate', 'generation.draft', 'generation.draw', 'generation.extract', 'generation.judge']);

  const one = parsed(await client.callTool({ name: 'capability_get', arguments: { id: 'read-file' } }));
  assert.equal(one.id, 'filesystem.read_file');
  assert.ok(one.legacyIds.includes('read-file'));
  assert.equal(one.provider.type, 'native');
});

test('capability_invoke：只允许 exposure=direct；模型传 approved:true 不能自我批准', async () => {
  // direct 级能力（text.diff）直接调用成功
  const ok = parsed(await client.callTool({ name: 'capability_invoke', arguments: { id: 'text.diff', input: { oldText: 'a', newText: 'b' } } }));
  assert.equal(ok.ok, true);
  assert.equal(ok.provider, 'native');

  // workflow 级能力不能直接调用（exposure 强制）
  const blocked = parsed(await client.callTool({ name: 'capability_invoke', arguments: { id: 'text.encode', input: { text: 'hello' } } }));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'CAPABILITY_NOT_EXPOSED');

  const bad = parsed(await client.callTool({ name: 'capability_invoke', arguments: { id: 'text.diff', input: {} } }));
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'SCHEMA_INVALID');

  // approval=policy 的写能力：没有可信审批来源 → APPROVAL_REQUIRED
  const denied = parsed(await client.callTool({ name: 'capability_invoke', arguments: { id: 'filesystem.promote_file', input: {} } }));
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'APPROVAL_REQUIRED');
  // 模型尝试在参数里塞 approved:true：不是 Schema 字段，也不能作为审批凭证
  const selfApproved = parsed(await client.callTool({
    name: 'capability_invoke',
    arguments: { id: 'filesystem.promote_file', input: {}, approved: true },
  }));
  assert.equal(selfApproved.ok, false);
  assert.equal(selfApproved.error.code, 'APPROVAL_REQUIRED');

  // 工具 Schema 里没有 approved 参数
  const { tools } = await client.listTools();
  const invokeTool = tools.find((t) => t.name === 'capability_invoke');
  assert.equal(Object.hasOwn(invokeTool.inputSchema.properties ?? {}, 'approved'), false);
});

test('workflow_run / workflow_validate / workflow_result：新旧 ID 混用的 Workflow 可跑通', async () => {
  const validated = parsed(await client.callTool({ name: 'workflow_validate', arguments: { programId: 'demo-encode' } }));
  assert.equal(validated.ok, true);

  const started = parsed(await client.callTool({ name: 'workflow_run', arguments: { programId: 'demo-encode', input: { text: '混合ID' }, waitMs: 15000 } }));
  assert.ok(started.runId);
  assert.equal(started.state, 'succeeded');

  const result = parsed(await client.callTool({ name: 'workflow_result', arguments: { runId: started.runId } }));
  assert.equal((result.output ?? result).text, '混合ID');

  // 旧工具 run_inline 也还能用
  const inline = parsed(await client.callTool({
    name: 'run_inline',
    arguments: {
      steps: [{ id: 'enc', capability: 'encode-text', input: { text: '旧工具' } }],
      waitMs: 15000,
    },
  }));
  assert.equal(inline.state, 'succeeded');
});

test('旧 list 工具保留兼容字段 functions / builtins + 新 capabilities', async () => {
  const listed = parsed(await client.callTool({ name: 'list', arguments: {} }));
  assert.ok(listed.functions.some((f) => f.id === 'draft'));
  assert.ok(listed.builtins.some((b) => b.id === 'read-file'));
  assert.ok(listed.capabilities.some((c) => c.id === 'generation.draft'));
  assert.ok(listed.programs.some((p) => p.id === 'demo-encode'));
});

test('未知工具名 → isError 结构化错误（不是协议崩溃）', async () => {
  const res = await client.callTool({ name: 'definitely_not_a_tool', arguments: {} });
  assert.equal(res.isError, true);
  const payload = parsed(res);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, 'UNKNOWN_TOOL');
});
