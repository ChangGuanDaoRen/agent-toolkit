// 统一 Capability 模型：单表注册 / 合同字段 / 旧 ID 别名 / 策略（approval、exposure）/
// 环境变量新旧前缀优先级 / 工作区新目录布局。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import * as service from '../src/core/service.mjs';
import * as registry from '../src/core/registry.mjs';

const tmpDirs = [];
async function tmp(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
after(async () => {
  for (const dir of tmpDirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

test('统一 Registry：native / llm 同表；能力带完整合同字段', () => {
  const caps = service.describeCapabilities();
  assert.ok(caps.length >= 30);
  for (const cap of caps) {
    assert.ok(['native', 'llm', 'mcp'].includes(cap.provider?.type), `${cap.id} provider`);
    assert.ok(Array.isArray(cap.effects) && cap.effects.length > 0, `${cap.id} effects`);
    assert.ok(['none', 'run_staging', 'run_output', 'workspace'].includes(cap.writeScope), `${cap.id} writeScope`);
    assert.ok(['idempotent', 'non_idempotent', 'unknown'].includes(cap.idempotency), `${cap.id} idempotency`);
    assert.ok(['none', 'required', 'policy'].includes(cap.approval), `${cap.id} approval`);
    assert.ok(['direct', 'workflow', 'internal'].includes(cap.exposure), `${cap.id} exposure`);
    assert.ok(cap.legacyIds.length > 0, `${cap.id} 应保留旧 ID 别名`);
  }
  // 关键能力的语义字段
  const draft = service.describeOne('generation.draft', 'full');
  assert.equal(draft.provider.type, 'llm');
  assert.ok(draft.effects.includes('network') && draft.effects.includes('model.inference'));
  assert.equal(draft.idempotency, 'idempotent');
  assert.equal(draft.exposure, 'direct');

  const promote = service.describeOne('filesystem.promote_file', 'full');
  assert.equal(promote.writeScope, 'run_output');
  assert.equal(promote.idempotency, 'non_idempotent');
  assert.equal(promote.approval, 'policy');
  assert.ok(promote.effects.includes('filesystem.write'));

  // 数据交接类语法默认藏在 Workflow 层（exposure=workflow）
  for (const id of ['text.encode', 'text.decode', 'data.json.get', 'data.csv.parse', 'text.fill_template']) {
    assert.equal(service.describeOne(id).exposure, 'workflow', `${id} 应为 workflow 级`);
  }
  assert.equal(service.describeOne('document.extract').exposure, 'direct');
});

test('旧 ID 别名：注册键只有规范 ID，旧 ID 能解析到同一合同', () => {
  assert.equal(registry.getExecutable('read-file').id, 'filesystem.read_file');
  assert.equal(registry.getExecutable('filesystem.read_file').id, 'filesystem.read_file');
  assert.equal(registry.getExecutable('draft').id, 'generation.draft');
  assert.throws(() => registry.getExecutable('nope-nope'), /UNKNOWN_CAPABILITY/);
  // 列表里不再出现旧 ID（新视图）；旧视图 functions/builtins 仍按旧 ID 给兼容客户端
  const all = service.describeAll('summary');
  assert.equal(all.capabilities.some((c) => c.id === 'draft'), false);
  assert.equal(all.functions.some((c) => c.id === 'draft'), true);
  assert.equal(all.capabilities.some((c) => c.id === 'generation.draft'), true);
});

test('统一 invoke：旧 ID / 规范 ID 都可调，返回归一化结果；approval 策略在受控入口生效', async () => {
  const ok = await service.invokeCapability('text.encode', { text: '你好' });
  assert.equal(ok.ok, true);
  assert.equal(ok.capabilityId, 'text.encode');
  assert.equal(ok.provider, 'native');
  assert.equal(Buffer.from(ok.result.base64, 'base64').toString('utf8'), '你好');

  const alias = await service.invokeCapability('encode-text', { text: 'abc' });
  assert.equal(alias.ok, true);
  assert.equal(alias.capabilityId, 'text.encode');

  const bad = await service.invokeCapability('text.encode', { wrong: 1 });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'SCHEMA_INVALID');

  // 写外部/落盘的 commit 能力：受控入口（enforceApproval）先要批准
  const denied = await service.invokeCapability('filesystem.promote_file', {}, { enforceApproval: true });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'APPROVAL_REQUIRED');
  // approved:true 放行 approval 检查（随后因缺运行上下文而在能力内部失败，不再报 APPROVAL）
  const allowed = await service.invokeCapability('filesystem.promote_file', {}, { enforceApproval: true, approved: true });
  assert.equal(allowed.ok, false);
  assert.notEqual(allowed.error.code, 'APPROVAL_REQUIRED');
});

test('环境变量优先级：AGENT_TOOLKIT_* 覆盖 MY_WORKSHOP_*；只设旧名仍可读', async () => {
  const savedNew = process.env.AGENT_TOOLKIT_DATA_DIR;
  const savedOld = process.env.MY_WORKSHOP_DATA_DIR;
  process.env.MY_WORKSHOP_DATA_DIR = 'C:/from-legacy';
  delete process.env.AGENT_TOOLKIT_DATA_DIR;
  const { getEnv } = await import('../src/core/env.mjs');
  assert.equal(getEnv('DATA_DIR'), 'C:/from-legacy');
  process.env.AGENT_TOOLKIT_DATA_DIR = 'C:/from-new';
  assert.equal(getEnv('DATA_DIR'), 'C:/from-new');
  if (savedNew === undefined) delete process.env.AGENT_TOOLKIT_DATA_DIR; else process.env.AGENT_TOOLKIT_DATA_DIR = savedNew;
  if (savedOld === undefined) delete process.env.MY_WORKSHOP_DATA_DIR; else process.env.MY_WORKSHOP_DATA_DIR = savedOld;
});

test('工作区目录布局：旧 .my-workshop 继续可读，新工作区默认 .agent-toolkit', async () => {
  const { dataRootOf, workflowsDirOf } = await import('../src/core/workspace.mjs');
  const legacy = await tmp('ws-layout-legacy-');
  await fs.mkdir(path.join(legacy, '.my-workshop', 'runs'), { recursive: true });
  await fs.mkdir(path.join(legacy, 'programs'), { recursive: true });
  assert.equal(dataRootOf(legacy), path.join(legacy, '.my-workshop'));
  assert.equal(workflowsDirOf(legacy), path.join(legacy, 'programs'));

  const next = await tmp('ws-layout-next-');
  await fs.mkdir(path.join(next, 'workflows'), { recursive: true });
  assert.equal(dataRootOf(next), path.join(next, '.agent-toolkit'));
  assert.equal(workflowsDirOf(next), path.join(next, 'workflows'));
});

test('迁移脚本：默认只规划；--apply 复制并校验，旧目录保留；目标已存在则拒绝', async () => {
  const ws = await tmp('ws-migrate-');
  await fs.mkdir(path.join(ws, '.my-workshop', 'runs', 'run-1', 'logs'), { recursive: true });
  await fs.writeFile(path.join(ws, '.my-workshop', 'runs', 'run-1', 'logs', 'events.jsonl'), '{"a":1}\n', 'utf8');
  await fs.mkdir(path.join(ws, 'programs', 'demo'), { recursive: true });
  await fs.writeFile(path.join(ws, 'programs', 'demo', 'program.json'), '{"steps":[]}', 'utf8');
  const script = path.join(import.meta.dirname, '..', 'scripts', 'migrate-workshop.mjs');

  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', (code) => resolve({ code, out }));
  });

  const dry = await run([ws, '--programs']);
  assert.equal(dry.code, 0);
  assert.match(dry.out, /dry-run/);
  await assert.rejects(fs.stat(path.join(ws, '.agent-toolkit')));

  const applied = await run([ws, '--programs', '--apply']);
  assert.equal(applied.code, 0);
  const copied = await fs.readFile(path.join(ws, '.agent-toolkit', 'runs', 'run-1', 'logs', 'events.jsonl'), 'utf8');
  assert.equal(copied, '{"a":1}\n');
  await fs.stat(path.join(ws, 'workflows', 'demo', 'program.json'));
  await fs.stat(path.join(ws, '.my-workshop', 'runs', 'run-1')); // 旧目录保留

  const again = await run([ws, '--apply']);
  assert.equal(again.code, 1);
  assert.match(again.out, /目标已存在/);
});
