// 权限/路径/loopback 安全回归：全盘读排除秘密目录；process-run 仅在工作区内执行；Loopback 按 Server 配置。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run as readFileRun } from '../src/capabilities/read-file.mjs';
import { run as listDirRun } from '../src/capabilities/list-dir.mjs';
import { run as processRun } from '../src/capabilities/process-run.mjs';
import { contract as processContract } from '../src/capabilities/process-run.mjs';
import { assertSafeHttpUrl, normalizeLoopbackPolicy, validateServers } from '../src/mcp/client/config.mjs';
import { isSecretPath } from '../src/core/paths.mjs';

const cleanup = [];
test.after(async () => { for (const d of cleanup) await fs.rm(d, { recursive: true, force: true }).catch(() => {}); });

async function tmp(prefix) {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanup.push(d);
  return d;
}

test('秘密目录：读/列/进程 cwd 在入口拒绝；全盘其他目录可读', async () => {
  const base = await tmp('atk-secret-');
  const secret = path.join(base, 'vault');
  const publicDir = path.join(base, 'public');
  await fs.mkdir(secret); await fs.mkdir(publicDir);
  await fs.writeFile(path.join(secret, 'vault.json'), '{"token":"x"}');
  await fs.writeFile(path.join(publicDir, 'a.txt'), 'public-content');
  const prev = process.env.AGENT_TOOLKIT_SECRET_DIRS;
  process.env.AGENT_TOOLKIT_SECRET_DIRS = secret;
  try {
    assert.equal(isSecretPath(path.join(secret, 'vault.json')), true);
    const pub = await readFileRun({ path: path.join(publicDir, 'a.txt') }, { workshopDir: publicDir });
    assert.equal(Buffer.from(pub.base64, 'base64').toString('utf8'), 'public-content');
    await assert.rejects(() => readFileRun({ path: path.join(secret, 'vault.json') }, { workshopDir: publicDir }), /SECRET_PATH_DENIED/);
    await assert.rejects(() => listDirRun({ dir: secret }, { workshopDir: publicDir }), /SECRET_PATH_DENIED/);
    await assert.rejects(() => processRun({ command: process.execPath, args: ['-e', 'console.log(1)'], cwd: secret }, { workshopDir: base }), /SECRET_PATH_DENIED/);
  } finally {
    if (prev === undefined) delete process.env.AGENT_TOOLKIT_SECRET_DIRS;
    else process.env.AGENT_TOOLKIT_SECRET_DIRS = prev;
  }
});

test('process-run：工作区内执行、参数数组、退出码与超时取消；工作区外 cwd 拒绝', async () => {
  const base = await tmp('atk-proc-');
  const ws = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  await fs.mkdir(ws); await fs.mkdir(outside);
  const ok = await processRun({ command: process.execPath, args: ['-e', 'console.log(JSON.stringify({cwd:process.cwd()}))'] }, { workshopDir: ws });
  assert.equal(ok.ok, true);
  assert.equal(JSON.parse(ok.stdout.trim()).cwd.toLowerCase(), (await fs.realpath(ws)).toLowerCase());
  await assert.rejects(() => processRun({ command: process.execPath, args: ['-e', '0'], cwd: outside }, { workshopDir: ws }), /PATH_OUTSIDE_WORKSHOP/);
  const timed = await processRun({ command: process.execPath, args: ['-e', 'setTimeout(()=>{},10000)'], timeoutMs: 200 }, { workshopDir: ws });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.ok, false);
  assert.equal(processContract.id, 'process.run');
  assert.equal(processContract.approval, 'none');
});

test('process-run 超时：等进程树清理完再返回，子孙进程不残留', async () => {
  const base = await tmp('atk-tree-');
  const ws = path.join(base, 'ws');
  await fs.mkdir(ws);
  const pidFile = path.join(ws, 'child.pid');
  const code = [
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    'setInterval(() => {}, 1000);',
  ].join(' ');
  const out = await processRun({ command: process.execPath, args: ['-e', code], timeoutMs: 900 }, { workshopDir: ws });
  assert.equal(out.timedOut, true);
  assert.equal(out.status, 'timeout');
  assert.equal(out.treeKilled, true, '返回前必须确认进程树已结束');
  const childPid = Number(await fs.readFile(pidFile, 'utf8'));
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  let alive = true;
  try { process.kill(childPid, 0); } catch { alive = false; }
  assert.equal(alive, false, '父进程超时被杀后，子进程不能还活着');
  const cancelled = await processRun({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], timeoutMs: 30000 }, { workshopDir: ws, signal: AbortSignal.timeout(600) });
  assert.equal(cancelled.aborted || cancelled.timedOut, true);
});

test('loopback 按 Server 配置：只放行配置的主机/端口/路径；默认仍拒绝私网/明文', () => {
  const policy = normalizeLoopbackPolicy({ hosts: ['127.0.0.1'], ports: [8765], paths: ['/mcp'] });
  const ok = assertSafeHttpUrl('http://127.0.0.1:8765/mcp/v1', { loopbackPolicy: policy });
  assert.equal(ok.hostname, '127.0.0.1');
  assert.throws(() => assertSafeHttpUrl('http://127.0.0.1:9999/mcp', { loopbackPolicy: policy }), /MCP_URL_BLOCKED/);
  assert.throws(() => assertSafeHttpUrl('http://127.0.0.1:8765/other', { loopbackPolicy: policy }), /MCP_URL_BLOCKED/);
  assert.throws(() => assertSafeHttpUrl('http://192.168.1.2:8765/mcp', { loopbackPolicy: policy }), /MCP_URL_BLOCKED/);
  assert.throws(() => assertSafeHttpUrl('http://127.0.0.1:8765/mcp', {}), /MCP_URL_BLOCKED|MCP_INSECURE_URL/);
  assert.throws(() => normalizeLoopbackPolicy({ hosts: ['192.168.1.2'] }), /MCP_CONFIG_INVALID/);
  const servers = validateServers([{ id: 'local', transport: 'http', url: 'http://127.0.0.1:8765/mcp', loopback: { hosts: ['127.0.0.1'], ports: [8765], paths: ['/mcp'] } }]);
  assert.equal(servers[0].loopback.ports[0], 8765);
  assert.throws(() => validateServers([{ id: 'bad', transport: 'http', url: 'http://127.0.0.1:8765/mcp', loopback: { hosts: ['10.0.0.1'] } }]), /MCP_CONFIG_INVALID/);
});
