// 文件整理能力：move-path / delete-path（回收站）/ restore-path。
// 重点覆盖：越界、junction、同名冲突、递归删除、dry-run、恢复、不可重复（map 禁止）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { run as movePath } from '../src/capabilities/move-path.mjs';
import { run as deletePath } from '../src/capabilities/delete-path.mjs';
import { run as restorePath } from '../src/capabilities/restore-path.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function workshop() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'org-'));
  dirs.push(root);
  return root;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/* ---------- move-path ---------- */

test('move-path：文件搬到子目录，返回大小与内容哈希', async () => {
  const root = await workshop();
  await fs.writeFile(path.join(root, 'a.txt'), '内容', 'utf8');
  const out = await movePath({ path: 'a.txt', to: 'archive/a.txt' }, { workshopDir: root });
  assert.equal(out.type, 'file');
  assert.equal(out.bytes, 6);
  assert.equal(out.sha256, sha256('内容'));
  assert.equal(await fs.readFile(path.join(root, 'archive', 'a.txt'), 'utf8'), '内容');
  assert.equal(await fs.stat(path.join(root, 'a.txt')).then(() => true).catch(() => false), false);
});

test('move-path：目标已存在默认改名加 -v2，不覆盖', async () => {
  const root = await workshop();
  await fs.writeFile(path.join(root, 'a.txt'), '第一', 'utf8');
  await fs.writeFile(path.join(root, 'b.txt'), '第二', 'utf8');
  const out = await movePath({ path: 'b.txt', to: 'a.txt' }, { workshopDir: root });
  assert.equal(out.renamed, true);
  assert.equal(path.basename(out.to), 'a-v2.txt');
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), '第一');
});

test('move-path：onConflict=fail 直接停；overwrite 先备份再覆盖', async () => {
  const root = await workshop();
  await fs.writeFile(path.join(root, 'a.txt'), '旧', 'utf8');
  await fs.writeFile(path.join(root, 'b.txt'), '新', 'utf8');
  await assert.rejects(() => movePath({ path: 'b.txt', to: 'a.txt', onConflict: 'fail' }, { workshopDir: root }), /FILE_EXISTS/);
  const out = await movePath({ path: 'b.txt', to: 'a.txt', onConflict: 'overwrite' }, { workshopDir: root });
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), '新');
  assert.ok(out.backup);
  assert.equal(await fs.readFile(out.backup, 'utf8'), '旧');
});

test('move-path：目录整体搬迁，给条目数', async () => {
  const root = await workshop();
  await fs.mkdir(path.join(root, 'src', 'inner'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'inner', 'x.txt'), 'x', 'utf8');
  await fs.writeFile(path.join(root, 'src', 'y.txt'), 'y', 'utf8');
  const out = await movePath({ path: 'src', to: 'dst' }, { workshopDir: root });
  assert.equal(out.type, 'dir');
  assert.equal(out.fileCount, 2);
  assert.equal(await fs.readFile(path.join(root, 'dst', 'inner', 'x.txt'), 'utf8'), 'x');
});

test('move-path：越界、搬进 .my-workshop、搬进自己子目录都拒绝', async () => {
  const root = await workshop();
  const outside = await workshop();
  await fs.writeFile(path.join(root, 'a.txt'), 'a', 'utf8');
  await fs.writeFile(path.join(outside, 'far.txt'), 'f', 'utf8');
  await assert.rejects(() => movePath({ path: 'a.txt', to: '../escape.txt' }, { workshopDir: root }), /PATH_OUTSIDE_WORKSHOP/);
  await assert.rejects(() => movePath({ path: 'a.txt', to: path.join(outside, 'x.txt') }, { workshopDir: root }), /PATH_OUTSIDE_WORKSHOP/);
  await assert.rejects(() => movePath({ path: 'a.txt', to: '.my-workshop/a.txt' }, { workshopDir: root }), /MOVE_RESERVED|PATH_OUTSIDE_WORKSHOP/);
  await fs.mkdir(path.join(root, 'dir', 'sub'), { recursive: true });
  await assert.rejects(() => movePath({ path: 'dir', to: 'dir/sub/dir' }, { workshopDir: root }), /MOVE_INTO_SELF/);
  await assert.rejects(() => movePath({ path: 'a.txt', to: 'a.txt' }, { workshopDir: root }), /MOVE_SAME_PATH/);
  await assert.rejects(() => movePath({ path: 'nope.txt', to: 'x.txt' }, { workshopDir: root }), /MOVE_SOURCE_MISSING/);
  await assert.rejects(() => movePath({ path: 'a.txt' }, { workshopDir: root }), /MOVE_NO_TO/);
  await assert.rejects(() => movePath({ path: 'a.txt', to: 'x.txt' }, {}), /MOVE_NO_WORKSHOP/);
});

test('move-path：junction 指到工作区外也带不出去', async (t) => {
  const root = await workshop();
  const outside = await workshop();
  await fs.writeFile(path.join(root, 'a.txt'), 'a', 'utf8');
  const link = path.join(root, 'link');
  try {
    await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('当前平台不允许创建链接');
    return;
  }
  await assert.rejects(() => movePath({ path: 'a.txt', to: 'link/a.txt' }, { workshopDir: root }), /PATH_OUTSIDE_WORKSHOP/);
});

/* ---------- delete-path ---------- */

test('delete-path：默认进回收站，写出清单，工作区里不再有', async () => {
  const root = await workshop();
  await fs.writeFile(path.join(root, 'gone.txt'), 'bye', 'utf8');
  const out = await deletePath({ path: 'gone.txt' }, { workshopDir: root, runId: 'run-20261214-001' });
  assert.equal(out.deleted, true);
  assert.equal(out.recoverable, true);
  assert.equal(out.bytes, 3);
  assert.equal(out.sha256, sha256('bye'));
  assert.equal(await fs.stat(path.join(root, 'gone.txt')).then(() => true).catch(() => false), false);
  // 回收站里能找回原文件
  assert.equal(await fs.readFile(out.trashPath, 'utf8'), 'bye');
  // 清单有原路径、时间、哈希、来源运行
  const manifest = (await fs.readFile(out.manifestPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const entry = manifest.at(-1);
  assert.equal(entry.relativePath, 'gone.txt');
  assert.equal(entry.sha256, sha256('bye'));
  assert.equal(entry.runId, 'run-20261214-001');
  assert.equal(typeof entry.deletedAt, 'string');
});

test('delete-path：目录要显式 recursive；dry-run 只列不动', async () => {
  const root = await workshop();
  await fs.mkdir(path.join(root, 'd', 'sub'), { recursive: true });
  await fs.writeFile(path.join(root, 'd', 'a.txt'), 'a', 'utf8');
  await fs.writeFile(path.join(root, 'd', 'sub', 'b.txt'), 'bb', 'utf8');
  await assert.rejects(() => deletePath({ path: 'd' }, { workshopDir: root }), /DELETE_NEED_RECURSIVE/);

  const dry = await deletePath({ path: 'd', recursive: true, dryRun: true }, { workshopDir: root });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.deleted, false);
  assert.equal(dry.entries, 2);
  assert.equal(dry.bytes, 3);
  assert.ok(await fs.stat(path.join(root, 'd', 'a.txt')).then(() => true).catch(() => false));

  const real = await deletePath({ path: 'd', recursive: true }, { workshopDir: root });
  assert.equal(real.deleted, true);
  assert.equal(real.entries, 2);
  assert.equal(await fs.stat(path.join(root, 'd')).then(() => true).catch(() => false), false);
});

test('delete-path：拒绝删工作区根、.my-workshop、越界、不存在的路径', async () => {
  const root = await workshop();
  await fs.mkdir(path.join(root, '.my-workshop', 'runs'), { recursive: true });
  await fs.writeFile(path.join(root, '.my-workshop', 'runs', 'x.json'), '{}', 'utf8');
  await assert.rejects(() => deletePath({ path: '.' }, { workshopDir: root }), /DELETE_WORKSHOP_ROOT/);
  await assert.rejects(() => deletePath({ path: '.my-workshop', recursive: true }, { workshopDir: root }), /DELETE_RESERVED/);
  await assert.rejects(() => deletePath({ path: '.my-workshop/runs', recursive: true }, { workshopDir: root }), /DELETE_RESERVED/);
  await assert.rejects(() => deletePath({ path: '../x' }, { workshopDir: root }), /PATH_OUTSIDE_WORKSHOP/);
  await assert.rejects(() => deletePath({ path: 'nope.txt' }, { workshopDir: root }), /DELETE_MISSING/);
  await assert.rejects(() => deletePath({}, { workshopDir: root }), /DELETE_NO_PATH/);
  await assert.rejects(() => deletePath({ path: 'a' }, {}), /DELETE_NO_WORKSHOP/);
});

test('delete-path：同一次运行删两个同名文件不会互相覆盖回收站落点', async () => {
  const root = await workshop();
  await fs.mkdir(path.join(root, 'a'), { recursive: true });
  await fs.mkdir(path.join(root, 'b'), { recursive: true });
  await fs.writeFile(path.join(root, 'a', 'x.txt'), 'A', 'utf8');
  await fs.writeFile(path.join(root, 'a', 'x.txt.bak'), 'A2', 'utf8');
  // 两次删同一个相对路径（第二次是删掉后又建出来再删）
  await deletePath({ path: 'a/x.txt' }, { workshopDir: root, runId: 'run-20261214-002' });
  await fs.writeFile(path.join(root, 'a', 'x.txt'), 'B', 'utf8');
  const second = await deletePath({ path: 'a/x.txt' }, { workshopDir: root, runId: 'run-20261214-002' });
  assert.notEqual(second.trashPath, path.join(root, '.my-workshop', 'trash', 'run-20261214-002', 'a', 'x.txt'));
  assert.equal(await fs.readFile(second.trashPath, 'utf8'), 'B');
});

/* ---------- restore-path ---------- */

test('restore-path：按 runId 恢复最近删的一条，回到原位置', async () => {
  const root = await workshop();
  await fs.writeFile(path.join(root, 'keep.txt'), 'K', 'utf8');
  await deletePath({ path: 'keep.txt' }, { workshopDir: root, runId: 'run-20261214-003' });
  assert.equal(await fs.stat(path.join(root, 'keep.txt')).then(() => true).catch(() => false), false);
  const out = await restorePath({ runId: 'run-20261214-003' }, { workshopDir: root });
  assert.equal(out.restoredTo, path.join(await fs.realpath(root), 'keep.txt'));
  assert.equal(await fs.readFile(path.join(root, 'keep.txt'), 'utf8'), 'K');
});

test('restore-path：原位置已有文件时不覆盖，改存 .restored', async () => {
  const root = await workshop();
  await fs.writeFile(path.join(root, 'dup.txt'), 'OLD', 'utf8');
  await deletePath({ path: 'dup.txt' }, { workshopDir: root, runId: 'run-20261214-004' });
  await fs.writeFile(path.join(root, 'dup.txt'), 'NEW', 'utf8');
  const out = await restorePath({ runId: 'run-20261214-004' }, { workshopDir: root });
  assert.equal(out.renamed, true);
  assert.equal(await fs.readFile(path.join(root, 'dup.txt'), 'utf8'), 'NEW');
  assert.equal(await fs.readFile(out.restoredTo, 'utf8'), 'OLD');
});

test('restore-path：指定 relativePath 精确恢复；找不到就报错', async () => {
  const root = await workshop();
  await fs.mkdir(path.join(root, 'm'));
  await fs.writeFile(path.join(root, 'm', 'one.txt'), '1', 'utf8');
  await fs.writeFile(path.join(root, 'm', 'two.txt'), '2', 'utf8');
  await deletePath({ path: 'm/one.txt' }, { workshopDir: root, runId: 'run-20261214-005' });
  await deletePath({ path: 'm/two.txt' }, { workshopDir: root, runId: 'run-20261214-005' });
  const out = await restorePath({ runId: 'run-20261214-005', relativePath: 'm/one.txt' }, { workshopDir: root });
  assert.equal(await fs.readFile(path.join(root, 'm', 'one.txt'), 'utf8'), '1');
  assert.equal(out.relativePath, 'm/one.txt');
  await assert.rejects(() => restorePath({ runId: 'run-20261214-005', relativePath: 'nope.txt' }, { workshopDir: root }), /RESTORE_NOT_FOUND/);
  await assert.rejects(() => restorePath({ runId: 'run-99999999-999' }, { workshopDir: root }), /RESTORE_NOTHING/);
  await assert.rejects(() => restorePath({}, { workshopDir: root }), /RESTORE_NO_TARGET/);
  await assert.rejects(() => restorePath({ runId: 'x' }, {}), /RESTORE_NO_WORKSHOP/);
});

test('三个能力的合同自洽：boundary=organize、writes=true、effect=fs', async () => {
  const { contract: move } = await import('../src/capabilities/move-path.mjs');
  const { contract: del } = await import('../src/capabilities/delete-path.mjs');
  const { contract: restore } = await import('../src/capabilities/restore-path.mjs');
  for (const contract of [move, del, restore]) {
    assert.equal(contract.boundary, 'organize');
    assert.equal(contract.writes, true);
    assert.equal(contract.effect, 'fs');
    assert.equal(contract.reversible, true);
  }
});
