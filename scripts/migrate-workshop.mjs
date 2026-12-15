#!/usr/bin/env node
// 显式数据目录迁移工具（默认只规划，不改任何文件）：
//   <工作区>/.my-workshop  →  <工作区>/.agent-toolkit
//   <工作区>/programs      →  <工作区>/workflows          （加 --programs 才做）
//
// 安全规则：
//   - 默认 dry-run；--apply 才真正复制
//   - 目标已存在就拒绝（MCP_MIGRATE_TARGET_EXISTS），不覆盖
//   - 复制后逐个文件校验大小（并可选 sha256），校验不过不算成功
//   - 不删除旧目录（旧数据保留，可回退）
import fs from 'node:fs/promises';
import path from 'node:path';

function parseArgs(argv) {
  const args = { apply: false, programs: false, dir: '', verifyHash: false };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--apply') args.apply = true;
    else if (item === '--programs') args.programs = true;
    else if (item === '--verify-hash') args.verifyHash = true;
    else if (!item.startsWith('--') && args.dir === '') args.dir = item;
  }
  return args;
}

async function listFiles(root, rel = '') {
  const out = [];
  const entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
  for (const entry of entries) {
    const child = rel === '' ? entry.name : path.join(rel, entry.name);
    if (entry.isDirectory()) out.push(...await listFiles(root, child));
    else if (entry.isFile()) out.push(child);
  }
  return out;
}

async function planOne(src, dst, { apply, verifyHash }) {
  let exists = true;
  try { await fs.stat(src); } catch { exists = false; }
  if (!exists) return { src, dst, action: 'skip', reason: '源目录不存在' };

  let dstExists = true;
  try { await fs.stat(dst); } catch { dstExists = false; }
  if (dstExists) return { src, dst, action: 'refuse', reason: '目标已存在（不覆盖）' };

  const files = await listFiles(src);
  if (!apply) return { src, dst, action: 'plan', files: files.length, note: 'dry-run（加 --apply 才执行）' };

  await fs.mkdir(dst, { recursive: true });
  await fs.cp(src, dst, { recursive: true, errorOnExist: false, force: false });
  const copied = await listFiles(dst);
  if (copied.length !== files.length) {
    return { src, dst, action: 'verify-failed', reason: `文件数不一致：源 ${files.length}，目标 ${copied.length}（保留旧目录）` };
  }
  let mismatched = 0;
  for (const rel of files) {
    const a = await fs.stat(path.join(src, rel));
    const b = await fs.stat(path.join(dst, rel));
    if (a.size !== b.size) mismatched += 1;
    if (verifyHash) {
      const [ha, hb] = await Promise.all([
        fs.readFile(path.join(src, rel)).then((x) => x.toString('base64')),
        fs.readFile(path.join(dst, rel)).then((x) => x.toString('base64')),
      ]);
      if (ha !== hb) mismatched += 1;
    }
  }
  if (mismatched > 0) return { src, dst, action: 'verify-failed', reason: `${mismatched} 个文件大小/内容不一致（保留旧目录）` };
  return { src, dst, action: 'copied', files: files.length, oldKept: true };
}

const args = parseArgs(process.argv.slice(2));
if (!args.dir) {
  console.error('用法: node scripts/migrate-workshop.mjs <工作区目录> [--apply] [--programs] [--verify-hash]');
  process.exit(2);
}
const root = path.resolve(args.dir);
const layout = await planOne(path.join(root, '.my-workshop'), path.join(root, '.agent-toolkit'), args);
const programs = args.programs
  ? await planOne(path.join(root, 'programs'), path.join(root, 'workflows'), args)
  : { action: 'skip', reason: '未加 --programs' };

const ok = [layout, programs].every((item) => ['skip', 'plan', 'copied'].includes(item.action));
process.stdout.write(`${JSON.stringify({ workspace: root, apply: args.apply, data: layout, workflows: programs, ok }, null, 2)}\n`);
process.exitCode = ok ? 0 : 1;
