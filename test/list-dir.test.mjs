// list-dir 的单元测试：只发现文件、不读内容；越界、符号链接、超大目录、分页。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run as listDir } from '../src/capabilities/list-dir.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function workshop() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'listdir-'));
  dirs.push(root);
  return root;
}

test('list-dir：默认只列直接子项，跳过 .my-workshop 与 node_modules', async () => {
  const root = await workshop();
  await fs.writeFile(path.join(root, 'a.txt'), 'A', 'utf8');
  await fs.mkdir(path.join(root, 'sub'));
  await fs.writeFile(path.join(root, 'sub', 'inner.txt'), 'I', 'utf8');
  await fs.mkdir(path.join(root, '.my-workshop'));
  await fs.mkdir(path.join(root, 'node_modules'));
  await fs.writeFile(path.join(root, '.env'), 'x', 'utf8');

  const out = await listDir({}, { workshopDir: root });
  const names = out.items.map((item) => item.path);
  assert.deepEqual(names, ['a.txt', 'sub']);
  assert.equal(out.truncated, false);
  assert.equal(out.total, 2);
  const file = out.items.find((item) => item.path === 'a.txt');
  assert.equal(file.type, 'file');
  assert.equal(file.bytes, 1);
  assert.match(file.mtime, /^\d{4}-\d{2}-\d{2}T/);
  // 目录的 bytes 无意义，给 null
  assert.equal(out.items.find((item) => item.path === 'sub').bytes, null);
});

test('list-dir：depth=1 会列出下一层；中间层目录也是条目', async () => {
  const root = await workshop();
  await fs.mkdir(path.join(root, 'sub'));
  await fs.writeFile(path.join(root, 'sub', 'inner.txt'), 'I', 'utf8');
  await fs.writeFile(path.join(root, 'top.txt'), 'T', 'utf8');
  const out = await listDir({ depth: 1 }, { workshopDir: root });
  assert.deepEqual(out.items.map((item) => item.path).sort(), ['sub', 'sub/inner.txt', 'top.txt']);
});

test('list-dir：types 过滤与 match 通配符', async () => {
  const root = await workshop();
  for (const name of ['report.pdf', 'report.docx', 'notes.txt']) {
    await fs.writeFile(path.join(root, name), 'x', 'utf8');
  }
  await fs.mkdir(path.join(root, 'docs'));
  const pdf = await listDir({ match: '*.pdf' }, { workshopDir: root });
  assert.deepEqual(pdf.items.map((item) => item.path), ['report.pdf']);
  const onlyDirs = await listDir({ types: 'dir' }, { workshopDir: root });
  assert.deepEqual(onlyDirs.items.map((item) => item.path), ['docs']);
  // 子串匹配不区分大小写
  const report = await listDir({ match: 'REPORT' }, { workshopDir: root });
  assert.equal(report.items.length, 2);
});

test('list-dir：分页与截断标识', async () => {
  const root = await workshop();
  for (let i = 0; i < 30; i += 1) await fs.writeFile(path.join(root, `f${String(i).padStart(2, '0')}.txt`), 'x', 'utf8');
  const first = await listDir({ limit: 10 }, { workshopDir: root });
  assert.equal(first.items.length, 10);
  assert.equal(first.total, 30);
  assert.equal(first.truncated, true);
  assert.equal(first.nextOffset, 10);
  const last = await listDir({ limit: 10, offset: 20 }, { workshopDir: root });
  assert.equal(last.items.length, 10);
  assert.equal(last.nextOffset, undefined);
  assert.equal(last.truncated, false);
  // 两页不重叠
  const seen = new Set([...first.items, ...last.items].map((item) => item.path));
  assert.equal(seen.size, 20);
});

test('list-dir：includeIgnored / includeHidden 才看得到被跳过的目录', async () => {
  const root = await workshop();
  await fs.mkdir(path.join(root, '.my-workshop'));
  await fs.writeFile(path.join(root, '.my-workshop', 'state.json'), '{}', 'utf8');
  const plain = await listDir({}, { workshopDir: root });
  assert.equal(plain.items.length, 0);
  const ignored = await listDir({ includeIgnored: true, depth: 1 }, { workshopDir: root });
  assert.ok(ignored.items.some((item) => item.path === '.my-workshop/state.json'));
});

test('list-dir：全盘可读（仍排除秘密目录），相对路径以工作区为基准', async () => {
  const root = await workshop();
  const outside = await workshop();
  await fs.writeFile(path.join(outside, 'public-data.txt'), 's', 'utf8');
  const names = await listDir({ dir: outside }, { workshopDir: root });
  assert.ok(names.items.some((item) => item.path === 'public-data.txt'));
  // 秘密目录在入口直接拒绝
  const prev = process.env.AGENT_TOOLKIT_SECRET_DIRS;
  process.env.AGENT_TOOLKIT_SECRET_DIRS = outside;
  try {
    await assert.rejects(listDir({ dir: outside }, { workshopDir: root }), /SECRET_PATH_DENIED/);
    await assert.rejects(listDir({ dir: path.basename(outside) }, { workshopDir: path.dirname(outside) }), /SECRET_PATH_DENIED/);
    // 列出父目录时隐藏秘密目录条目
    const parent = await listDir({ dir: '.', depth: 1, includeHidden: true }, { workshopDir: path.dirname(outside) });
    assert.equal(parent.items.some((item) => item.path === path.basename(outside)), false);
  } finally {
    if (prev === undefined) delete process.env.AGENT_TOOLKIT_SECRET_DIRS;
    else process.env.AGENT_TOOLKIT_SECRET_DIRS = prev;
  }
  const self = await listDir({ dir: '.' }, { workshopDir: root });
  assert.equal(self.dir, await fs.realpath(root));
});

test('list-dir：符号链接不在递归扫描中跟随（仍可按明确路径直接读取）', async (t) => {
  const root = await workshop();
  const outside = await workshop();
  await fs.writeFile(path.join(outside, 'secret.txt'), 's', 'utf8');
  const link = path.join(root, 'escape');
  try {
    await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('当前平台不允许创建链接');
    return;
  }
  const listed = await listDir({ depth: 2 }, { workshopDir: root });
  assert.ok(!listed.items.some((item) => item.path.includes('secret.txt')));
});

test('list-dir：没有工作区根时可选绝对路径，不因缺工作区崩溃', async () => {
  const root = await workshop();
  await fs.writeFile(path.join(root, 'a.txt'), 'A', 'utf8');
  const out = await listDir({ dir: root }, {});
  assert.ok(out.items.some((item) => item.path === 'a.txt'));
});

test('list-dir：目录不存在 / 给了文件，都报结构化错误', async () => {
  const root = await workshop();
  await fs.writeFile(path.join(root, 'a.txt'), 'A', 'utf8');
  await assert.rejects(listDir({ dir: 'nope' }, { workshopDir: root }), /LIST_DIR_MISSING/);
  await assert.rejects(listDir({ dir: 'a.txt' }, { workshopDir: root }), /LIST_NOT_DIR/);
});

test('list-dir：空目录返回空数组而不是报错', async () => {
  const root = await workshop();
  const out = await listDir({}, { workshopDir: root });
  assert.deepEqual(out.items, []);
  assert.equal(out.total, 0);
  assert.equal(out.truncated, false);
});
