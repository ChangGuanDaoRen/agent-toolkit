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

test('并发同名交付：每条都拿到不同路径，没有任何一条被覆盖（版本号是原子占位）', async () => {
  const c = await ctx();
  const results = await Promise.all(Array.from({ length: 8 }, (_, index) => {
    // 每条内容不同，交付后才能逐条确认没被盖掉
    return fs.writeFile(path.join(c.stagingDir, `p${index}.txt`), `第${index}版`, 'utf8')
      .then(() => run({ path: `p${index}.txt`, name: 'same.txt' }, c));
  }));
  const paths = results.map((item) => item.path);
  assert.equal(new Set(paths).size, 8, `8 条并发交付不能撞名：${paths.join('、')}`);
  // 逐条内容都在，没有互相覆盖
  for (const [index, item] of results.entries()) {
    assert.equal(await fs.readFile(item.path, 'utf8'), `第${index}版`);
  }
  // 原名文件就是第一条（没有前作时直接落原名）：文件名集合要包含原名
  const names = paths.map((item) => path.basename(item)).sort();
  assert.ok(names.includes('same.txt'), `应有一条落原名：${names.join('、')}`);
});

test('并发覆盖同一文件：备份名互不相同，旧内容不被后一条盖掉', async () => {
  const c = await ctx();
  await run({ path: 'draft.txt', name: 'w.txt' }, c);
  const results = await Promise.all(Array.from({ length: 5 }, (_, index) => {
    return fs.writeFile(path.join(c.stagingDir, `w${index}.txt`), `覆盖${index}`, 'utf8')
      .then(() => run({ path: `w${index}.txt`, name: 'w.txt', onConflict: 'overwrite' }, c));
  }));
  const backups = results.map((item) => item.backup);
  assert.equal(new Set(backups).size, 5, `备份名必须唯一：${backups.join('、')}`);
  for (const backup of backups) {
    assert.ok(await fs.stat(backup).then(() => true).catch(() => false), `备份应存在：${backup}`);
  }
});

test('交付写入是「临时文件 + rename」：失败时目标文件原样不动，不留半截成品', async () => {
  const c = await ctx();
  const first = await run({ path: 'draft.txt', name: 'atomic.txt' }, c);
  const before = await fs.readFile(first.path, 'utf8');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => run({ path: 'draft.txt', name: 'atomic.txt', onConflict: 'overwrite' }, { ...c, signal: controller.signal }),
  );
  assert.equal(await fs.readFile(first.path, 'utf8'), before, '中途取消不能留下半截文件');
  const leftovers = (await fs.readdir(c.workshopDir)).filter((name) => name.includes('.tmp'));
  assert.deepEqual(leftovers, [], '不能留下临时文件');
});
