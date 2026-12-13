// 交付冲突：默认不覆盖、同名改版本号；要覆盖先备份；要停就报 FILE_EXISTS。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'my-workshop-delivery-'));
after(async () => { await fs.rm(base, { recursive: true, force: true }).catch(() => {}); });

const { run } = await import('../src/capabilities/promote-file.mjs');

async function ctx() {
  const stagingDir = await fs.mkdtemp(path.join(base, 'staging-'));
  const outputDir = await fs.mkdtemp(path.join(base, 'output-'));
  const workshopDir = await fs.mkdtemp(path.join(base, 'workshop-'));
  await fs.writeFile(path.join(stagingDir, 'draft.txt'), '第一版', 'utf8');
  return { stagingDir, outputDir, workshopDir, signal: new AbortController().signal };
}

test('同名交付默认换版本号，不覆盖已有成果', async () => {
  const c = await ctx();
  const first = await run({ path: 'draft.txt', name: 'report.txt' }, c);
  assert.equal(path.basename(first.path), 'report.txt');
  const second = await run({ path: 'draft.txt', name: 'report.txt' }, c);
  assert.equal(path.basename(second.path), 'report-v2.txt');
  assert.equal(second.renamed, true);
  assert.equal(await fs.readFile(first.path, 'utf8'), '第一版', '旧文件内容必须没动');
});

test('onConflict=fail 直接停，不写任何东西', async () => {
  const c = await ctx();
  await run({ path: 'draft.txt', name: 'a.txt' }, c);
  await assert.rejects(() => run({ path: 'draft.txt', name: 'a.txt', onConflict: 'fail' }, c), /FILE_EXISTS/);
});

test('要覆盖时先备份旧文件，备份内容与旧版一致', async () => {
  const c = await ctx();
  await run({ path: 'draft.txt', name: 'b.txt' }, c);
  await fs.writeFile(path.join(c.stagingDir, 'draft2.txt'), '第二版', 'utf8');
  const replaced = await run({ path: 'draft2.txt', name: 'b.txt', overwrite: true }, c);
  assert.equal(path.basename(replaced.path), 'b.txt');
  assert.ok(replaced.backup, '要给出备份路径');
  assert.equal(await fs.readFile(replaced.backup, 'utf8'), '第一版');
  assert.equal(await fs.readFile(replaced.path, 'utf8'), '第二版');
});
