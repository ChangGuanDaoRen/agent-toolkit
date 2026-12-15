// Runtime 生命周期与初始化顺序：
//   - 文件型 Workflow 引用 mcp.<server>.<tool>：Runtime 先连 MCP、注册远程能力、再加载 Workflow
//   - detached Worker 自己重建 MCP Client；父进程被杀后 Workflow 仍跑完；结果/日志可被别的进程读取
//   - 纯 Native Workflow 在 NO_MCP=1 时不会触发外部 MCP 连接
//   - MCP Server 与 CLI 共用同一套 Runtime 初始化
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const ROOT = path.join(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'src', 'main.mjs');
const MCP_ENTRY = path.join(ROOT, 'src', 'mcp.mjs');
const ECHO = path.join(ROOT, 'test-fixtures', 'mcp-echo-server.mjs');

const tmpDirs = [];
after(async () => {
  for (const dir of tmpDirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function makeWorkspace() {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-toolkit-runtime-'));
  tmpDirs.push(ws);
  await fs.mkdir(path.join(ws, 'workflows', 'mcp-demo'), { recursive: true });
  await fs.writeFile(path.join(ws, 'workflows', 'mcp-demo', 'manifest.json'), JSON.stringify({ title: 'MCP 示例' }), 'utf8');
  await fs.writeFile(path.join(ws, 'workflows', 'mcp-demo', 'program.json'), JSON.stringify({
    steps: [
      { id: 'echo', capability: 'mcp.echo.echo', input: { text: 'from-workflow' } },
      { id: 'enc', capability: 'text.encode', input: { text: '$steps.echo.output.structuredContent.echo' } },
    ],
  }), 'utf8');
  await fs.mkdir(path.join(ws, 'workflows', 'mcp-slow'), { recursive: true });
  await fs.writeFile(path.join(ws, 'workflows', 'mcp-slow', 'manifest.json'), JSON.stringify({ title: '慢 MCP 示例' }), 'utf8');
  await fs.writeFile(path.join(ws, 'workflows', 'mcp-slow', 'program.json'), JSON.stringify({
    steps: [
      { id: 'slow', capability: 'mcp.echo.slow', input: { ms: 900 } },
      { id: 'enc', capability: 'text.encode', input: { text: '$steps.slow.output.content.0.text' } },
    ],
  }), 'utf8');
  await fs.mkdir(path.join(ws, 'workflows', 'native-only'), { recursive: true });
  await fs.writeFile(path.join(ws, 'workflows', 'native-only', 'manifest.json'), JSON.stringify({ title: '纯本地' }), 'utf8');
  await fs.writeFile(path.join(ws, 'workflows', 'native-only', 'program.json'), JSON.stringify({
    steps: [
      { id: 'enc', capability: 'text.encode', input: { text: 'native' } },
      { id: 'dec', capability: 'text.decode', input: { base64: '$steps.enc.output.base64' } },
    ],
  }), 'utf8');
  await fs.writeFile(path.join(ws, 'mcp-servers.json'), JSON.stringify({
    servers: [{
      id: 'echo',
      transport: 'stdio',
      command: process.execPath,
      args: [ECHO],
      enabled: true,
      tools: {
        echo: { trust: 'read_only' },
        slow: { trust: 'read_only' },
      },
    }],
  }), 'utf8');
  return ws;
}

function runCli(args, env = {}, { onSpawn } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    if (onSpawn) onSpawn(child);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('文件型 Workflow 引用 mcp.*：workflow list / validate 在 Runtime 初始化后能加载并校验', async () => {
  const ws = await makeWorkspace();
  const listed = await runCli(['--workspace', ws, 'workflow', 'list']);
  assert.equal(listed.code, 0, listed.stderr);
  const payload = JSON.parse(listed.stdout);
  assert.ok(payload.workflows.some((w) => w.id === 'mcp-demo'), `mcp-demo 应已加载：${listed.stdout}`);
  assert.ok(payload.workflows.some((w) => w.id === 'mcp-slow'));
  assert.equal(payload.errors.length, 0, JSON.stringify(payload.errors));

  const validated = await runCli(['--workspace', ws, 'workflow', 'validate', 'mcp-demo']);
  assert.equal(validated.code, 0, validated.stderr);
  assert.equal(JSON.parse(validated.stdout).ok, true);

  // 直接跑一次文件型 MCP Workflow（detached Worker 自己重连 MCP）
  const ran = await runCli(['--workspace', ws, 'workflow', 'run', 'mcp-demo', '{}']);
  assert.equal(ran.code, 0, ran.stderr);
  const out = JSON.parse(ran.stdout);
  assert.equal(out.summary.status, 'succeeded');
  assert.equal(Buffer.from(out.result.output.base64, 'base64').toString('utf8'), 'from-workflow');
  assert.equal(out.summary.workshopRoot, ws);
});

test('detached Worker：run.json exec=worker，父进程被杀后继续跑完，结果可被另一进程读取', async () => {
  const ws = await makeWorkspace();
  const dataDir = path.join(ws, '.agent-toolkit');
  let killed = false;
  const started = runCli(['--workspace', ws, 'workflow', 'run', 'mcp-slow', '{}'], {}, {
    onSpawn: async (child) => {
      // 等 run.json 出现并确认是 worker 执行，再杀掉 CLI 父进程
      for (let i = 0; i < 100; i += 1) {
        const runsDir = path.join(dataDir, 'runs');
        let dirs = [];
        try { dirs = await fs.readdir(runsDir); } catch { dirs = []; }
        if (dirs.length > 0) {
          try {
            const meta = JSON.parse(await fs.readFile(path.join(runsDir, dirs[0], 'run.json'), 'utf8'));
            if (meta.exec === 'worker') {
              child.kill();
              killed = true;
              return;
            }
          } catch { /* 还没写完 */ }
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    },
  });
  await started;
  assert.equal(killed, true, '应在 run.json 出现 exec=worker 后杀掉 CLI 父进程');

  // 轮询 summary.json（由另一个进程读盘）
  const runsDir = path.join(dataDir, 'runs');
  const dirs = await fs.readdir(runsDir);
  assert.equal(dirs.length, 1);
  const runDir = path.join(runsDir, dirs[0]);
  let summary = null;
  for (let i = 0; i < 200; i += 1) {
    try {
      summary = JSON.parse(await fs.readFile(path.join(runDir, 'logs', 'summary.json'), 'utf8'));
      if (summary.status !== 'running' && summary.status !== 'pending') break;
    } catch { /* 还没写 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(summary, '父进程退出后 Worker 应继续并写出 summary');
  assert.equal(summary.status, 'succeeded', JSON.stringify(summary.failure ?? summary));
  const meta = JSON.parse(await fs.readFile(path.join(runDir, 'run.json'), 'utf8'));
  assert.equal(meta.exec, 'worker');
  // 结果用另一个 CLI 进程读取（detached 后仍可 result/inspect）
  const result = await runCli(['--workspace', ws, 'workflow', 'result', dirs[0]]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(Buffer.from(JSON.parse(result.stdout).output.base64, 'base64').toString('utf8'), 'slept:900');
});

test('纯 Native Workflow 不触发外部 MCP 连接（NO_MCP=1 也不影响本地执行）', async () => {
  const ws = await makeWorkspace();
  const ran = await runCli(['--workspace', ws, 'workflow', 'run', 'native-only', '{}'], { AGENT_TOOLKIT_NO_MCP: '1' });
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(JSON.parse(ran.stdout).summary.status, 'succeeded');

  // NO_MCP=1 时引用 mcp.* 的 Workflow 加载失败但给出明确原因，不是静默 UNKNOWN_CAPABILITY
  const list = await runCli(['--workspace', ws, 'workflow', 'list'], { AGENT_TOOLKIT_NO_MCP: '1' });
  const payload = JSON.parse(list.stdout);
  assert.equal(payload.workflows.some((w) => w.id === 'mcp-demo'), false);
  assert.ok(payload.errors.some((e) => /UNKNOWN_CAPABILITY:mcp\./.test(e.error)), JSON.stringify(payload.errors));

  const runMissing = await runCli(['--workspace', ws, 'workflow', 'run', 'mcp-demo', '{}'], { AGENT_TOOLKIT_NO_MCP: '1' });
  assert.equal(runMissing.code, 1);
  assert.match(runMissing.stderr, /WORKFLOW_UNAVAILABLE|UNKNOWN_PROGRAM|UNKNOWN_CAPABILITY/);
});

test('MCP Server 与 CLI 共用 Runtime 初始化：--workspace 下能列出并运行引用 mcp.* 的 Workflow', async () => {
  const ws = await makeWorkspace();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_ENTRY, '--workspace', ws],
    env: { ...process.env },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'runtime-test-client', version: '1.0.0' });
  await client.connect(transport);
  try {
    const listed = await client.callTool({ name: 'workflow_list', arguments: {} });
    const payload = listed.structuredContent ?? JSON.parse(listed.content[0].text);
    assert.ok(payload.workflows.some((w) => w.id === 'mcp-demo'), JSON.stringify(payload));
    const run = await client.callTool({ name: 'workflow_run', arguments: { programId: 'mcp-demo', input: {}, waitMs: 15000 } });
    const runPayload = run.structuredContent ?? JSON.parse(run.content[0].text);
    assert.equal(runPayload.state, 'succeeded', JSON.stringify(runPayload));
  } finally {
    await client.close().catch(() => {});
  }
});
