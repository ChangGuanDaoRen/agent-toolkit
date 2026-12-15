#!/usr/bin/env node
// agent-toolkit 面板（2026-12-13 第四版：界面照 my-agent，工作区类比Agent、工作流类比对话）。
// 一个进程看多个工作区：每个工作区＝一个目录（数据在 <工作区>/.agent-toolkit 或 <工作区>/data），
// 程序在 <工作区>/programs。请求串行进出，因为 service 的数据根与程序根都来自环境变量。
//   node src/panel.mjs [--port 8791] [--workshop <dir>]   # 给了 --workshop 就只列它一个
// 只开在 127.0.0.1；零依赖。
import { getEnv } from './core/env.mjs';
import { dataRootOf, workflowsDirOf, applyWorkspaceEnv, WORKSPACE_DIR, LEGACY_WORKSPACE_DIR } from './core/workspace.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { describeInputs } from './core/program-inputs.mjs';
import { isInside } from './core/paths.mjs';
import { assignIds, slugOf, WorkshopIdConflict } from './core/workshop-identity.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.dirname(HERE);
const PUBLIC = path.join(PROJECT, 'public');

function argValue(argv, name) {
  const at = argv.indexOf(name);
  return at < 0 ? '' : String(argv[at + 1] ?? '');
}

const port = Number(argValue(process.argv.slice(2), '--port') || 8791) || 8791;
const HOST = '127.0.0.1';
const workshopArg = argValue(process.argv.slice(2), '--workshop');

// 工作区＝有自己 workshop 文件夹的目录（2026-12-13）：扫已知根目录下的 `.agent-toolkit`（运行数据）
// 或 `data/runs`（本工具自己那种），不手写清单。
// 扫哪些根目录由 AGENT_TOOLKIT_SCAN_ROOTS 指定（分号或逗号分隔，可以给多个）；
// 不给就只扫仓库自身与桌面，别人克隆下来不会去翻作者机器上的私人目录。
const SCAN_ROOTS = (getEnv('SCAN_ROOTS') ?? ['C:/central', 'C:/tools', 'C:/work', 'C:/Users/ChangGuanDaoRen/Desktop'].join(';'))
  .split(/[;,]/).map((item) => item.trim()).filter(Boolean)
  .map((item) => path.resolve(item));
const SKIP_DIRS = new Set(['node_modules', '.git', 'temp']);

/** 真实路径（大小写归一由平台决定）：同一目录用不同写法指过来时算同一个工作区。 */
function pathKeyOf(dir) {
  let real = dir;
  try { real = fs.realpathSync.native(dir); } catch { /* 目录可能刚好被删 */ }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}
// 往下扫几层：默认三层足够覆盖「桌面/项目/子项目」，又不会去翻整块盘。
const SCAN_DEPTH = Number(getEnv('SCAN_DEPTH')) >= 0
  ? Number(getEnv('SCAN_DEPTH'))
  : 3;

/* dataRootOf / workflowsDirOf 来自 core/workspace.mjs：.agent-toolkit 优先，.my-workshop / programs 兼容 */

/**
 * 自动发现：从每个扫描根往下数有限层，碰到 `.agent-toolkit` 就算一个工作区；
 * 本工具自己的 data/runs 也算。同一个目录（真实路径相同）只算一次，
 * **不同路径但 basename 相同的目录各自保留**——去重按路径，不按名字。
 */
function discoverWorkshops() {
  const out = [];
  const seen = new Set();
  const push = (dir) => {
    const key = pathKeyOf(dir);
    if (seen.has(key)) return;
    const dataRoot = dataRootOf(dir);
    const hasRuns = fs.existsSync(path.join(dataRoot, 'runs'));
    const hasPrograms = fs.existsSync(path.join(dir, 'workflows')) || fs.existsSync(path.join(dir, 'programs'));
    if (!hasRuns && !hasPrograms) return;
    seen.add(key);
    out.push({ path: dir, name: path.basename(dir), dataRoot, programsDir: workflowsDirOf(dir) });
  };
  push(PROJECT);
  const walk = (dir, depth) => {
    if (depth < 0) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === WORKSPACE_DIR || entry.name === LEGACY_WORKSPACE_DIR) { push(dir); continue; }
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      walk(full, depth - 1);
    }
  };
  for (const root of SCAN_ROOTS) walk(root, SCAN_DEPTH);
  return out;
}

/** workshops.json：手写清单，给了就只认清单（路径不存在的那条静默跳过，别让一个旧路径拖垮整页）。 */
function readCustomList() {
  const custom = path.join(PROJECT, 'workshops.json');
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(custom, 'utf8')); } catch { return null; }
  if (!Array.isArray(parsed) || !parsed.length) return null;
  return parsed.flatMap((item) => {
    const dir = path.resolve(String(item.path ?? ''));
    if (!fs.existsSync(dir)) return [];
    return [{
      path: dir,
      name: String(item.name ?? path.basename(dir)),
      explicitId: item.id === undefined ? null : String(item.id),
      dataRoot: dataRootOf(dir),
      programsDir: workflowsDirOf(dir),
    }];
  });
}

const scanInfo = { roots: SCAN_ROOTS, depth: SCAN_DEPTH, source: workshopArg !== '' ? 'single' : 'auto' };
const workshops = [];
const byId = new Map();
const idAlias = new Map();
const ambiguousSlugs = new Set();

/**
 * （重新）构建工作区清单。启动时调一次；面板刷新按钮也调它——这样运行期间新建的工作区能被发现。
 * 不重启进程：只换 workshops / byId / idAlias / ambiguousSlugs 这几样，SSE、静态文件、
 * 正在跑的 run 都不受影响。已加载的工作流表按路径继承下来，免得每次刷新都把几十个程序文件重读一遍。
 *
 * id 计算是「先算完整份、再一次性替换」：中途发现冲突（显式 id 重复、哈希撞车）
 * 就抛 WorkshopIdConflict，现有工作区列表保持原样，面板不会因为一次坏配置变成空页。
 */
function rebuildWorkshops() {
  const previous = new Map(workshops.map((ws) => [pathKeyOf(ws.path), ws]));
  let entries;
  if (workshopArg !== '') {
    // 单工作区模式：--workshop 就是要「只看这一个」，刷新也不扩成全部。
    const dir = path.resolve(workshopArg);
    if (!fs.existsSync(dir)) throw new Error(`--workshop 指的目录不存在：${dir}`);
    entries = [{ path: dir, name: path.basename(dir), dataRoot: dataRootOf(dir), programsDir: workflowsDirOf(dir) }];
    scanInfo.source = 'single';
  } else {
    const custom = readCustomList();
    if (custom) { entries = custom; scanInfo.source = 'custom'; }
    else { entries = discoverWorkshops(); scanInfo.source = 'auto'; }
  }

  const assigned = assignIds(entries);
  const next = assigned.entries.map((entry) => {
    const old = previous.get(pathKeyOf(entry.path));
    return {
      ...entry,
      programsLoadedAt: old?.programsLoadedAt,
      programErrors: old?.programErrors ?? [],
    };
  });
  const before = new Set(previous.keys());
  const after = new Set(next.map((entry) => pathKeyOf(entry.path)));
  const added = next.filter((entry) => !before.has(pathKeyOf(entry.path)));
  const removed = [...previous.values()].filter((ws) => !after.has(pathKeyOf(ws.path)));

  // 到这一步才动状态：前面任何异常都不会让面板处在「半个工作区列表」的状态。
  workshops.length = 0;
  workshops.push(...next);
  byId.clear();
  for (const ws of workshops) byId.set(ws.id, ws);
  idAlias.clear();
  for (const [slug, id] of assigned.alias) idAlias.set(slug, id);
  ambiguousSlugs.clear();
  for (const slug of assigned.ambiguous) ambiguousSlugs.add(slug);

  return {
    total: workshops.length,
    added: added.map((entry) => ({ id: entry.id, name: entry.name, path: entry.path })),
    removed: removed.map((entry) => ({ id: entry.id, name: entry.name, path: entry.path })),
    roots: SCAN_ROOTS,
    depth: SCAN_DEPTH,
    source: scanInfo.source,
    single: workshopArg !== '',
  };
}

/** 兼容旧链接：裸 slug 只在没有歧义时解析；有歧义就必须用带哈希的完整 id。 */
function resolveWorkshopId(id) {
  if (byId.has(id)) return id;
  const aliased = idAlias.get(id);
  return aliased ? aliased : id;
}

try {
  rebuildWorkshops();
} catch (error) {
  console.error(`[panel] 工作区清单构建失败：${error?.message ?? error}`);
  if (error?.code === 'WORKSHOP_ID_CONFLICT' && Array.isArray(error.paths)) {
    for (const item of error.paths) console.error(`  冲突路径：${item}`);
  }
  process.exit(1);
}
if (!workshops.length) {
  console.error(`没有可用的工作区（目录里要有 programs/ 或 data/runs）。当前扫描根：${SCAN_ROOTS.join('、')}`);
  console.error('要扩大范围：设 AGENT_TOOLKIT_SCAN_ROOTS（分号分隔多个根目录），或在项目根写 workshops.json 列清单。');
  process.exit(1);
}

const service = await import('./core/service.mjs');
// 与 CLI / MCP Server / Worker 共用同一套 Runtime 初始化里的 MCP 阶段：
// 面板启动时连 enabled 的 MCP Server（若配置了 mcp-servers.json），工作区切换时 reloadPrograms
// 才能加载引用 mcp.* 能力的文件型 Workflow。失败不拦面板启动。
try {
  await service.initMcp({ connect: true, log: (line) => console.error(line) });
} catch (err) {
  console.error(`[panel] MCP 初始化失败（不影响本地能力）: ${err?.message ?? err}`);
}

/* ---------------- 串行请求：service 的数据根与程序根都来自环境变量，切工作区必须一个一个来 ---------------- */

let chain = Promise.resolve();
// 工作流表重装的冷却：面板每几百毫秒刷一次接口，重装一次要读几十个程序文件。
// 1500ms 内复用上一次结果；起跑、显式刷新、以及上次装载有错时强制重装。
const PROGRAMS_TTL_MS = 1500;
function inWorkshop(rawId, fn, { reload = false } = {}) {
  const id = resolveWorkshopId(rawId);
  const ws = byId.get(id);
  const run = async () => {
    if (!ws) {
      const error = new Error(ambiguousSlugs.has(rawId)
        ? `有两个及以上同名工作区，请用带后缀的 id：${workshops.filter((item) => slugOf(item.path) === rawId).map((item) => item.id).join('、')}`
        : `没有这个工作区：${rawId}${workshops.length ? `（现有：${workshops.map((item) => item.id).slice(0, 6).join('、')}）` : ''}`);
      error.statusCode = 404;
      throw error;
    }
    applyWorkspaceEnv(ws.path);
    // 工作流表是进程内一张全局 Map，而工作区可以各带一份 programs/：
    // 每处理一个工作区就按「全局库 + 这个工作区」重新装一次，别把 A 的工作流当 B 的。
    const stale = !ws.programsLoadedAt || Date.now() - ws.programsLoadedAt > PROGRAMS_TTL_MS;
    if (reload || stale || (ws.programErrors ?? []).length > 0) {
      ws.programErrors = await service.reloadPrograms().catch((error) => [{ program: '(装载)', error: String(error?.message ?? error) }]);
      ws.programsLoadedAt = Date.now();
    }
    return fn(ws);
  };
  const next = chain.then(run, run);
  chain = next.catch(() => {});
  return next;
}

/** 字段说明与必填从能力合同里取：contract.inputSchema.properties[字段] 的 description 与 required。 */
function fieldLookup() {
  const cache = new Map();
  return (capabilityId, field) => {
    if (typeof capabilityId !== 'string' || typeof field !== 'string') return null;
    let contract = cache.get(capabilityId);
    if (contract === undefined) {
      try {
        contract = service.describeOne(capabilityId, 'full');
      } catch {
        contract = null;
      }
      cache.set(capabilityId, contract);
    }
    const prop = contract?.inputSchema?.properties?.[field];
    if (!prop) return null;
    return {
      type: typeof prop.type === 'string' ? prop.type : undefined,
      description: typeof prop.description === 'string' ? prop.description : '',
      required: (contract.inputSchema.required ?? []).includes(field),
    };
  };
}

/* ---------------- 工作流清单：可运行的Workflow + 只在运行存档里出现过的工作流 ---------------- */

function runsDirOf(ws) {
  return path.join(ws.dataRoot, 'runs');
}

function recentRunIds(ws, limit = 200) {
  try {
    return fs.readdirSync(runsDirOf(ws)).filter((name) => name.startsWith('run-')).sort().reverse().slice(0, limit);
  } catch {
    return [];
  }
}

/** 从运行存档里取这条工作流当时的 steps（内联工作流只存在 run 目录里）。 */
function archivedSteps(ws, programId, runIds = recentRunIds(ws)) {
  for (const runId of runIds) {
    try {
      const program = JSON.parse(fs.readFileSync(path.join(runsDirOf(ws), runId, 'program.json'), 'utf8'));
      if (program?.id === programId && Array.isArray(program.steps) && program.steps.length) {
        return { program, runId };
      }
    } catch { /* 老 run 没留程序 */ }
  }
  return null;
}

/**
 * 一道工作流现在能不能跑、几步、从哪来：
 *   installed  本工作区 programs/ 里有Workflow文件（可改、可跑）
 *   archived   只在某次运行的存档里（照样能按存档再跑一次）
 */
function readWsSettings(ws) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(ws.dataRoot, 'settings.json'), 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function programCatalog(ws, runs) {
  const latest = new Map();
  for (const run of runs) {
    if (run.programId && !latest.has(run.programId)) latest.set(run.programId, run);
  }
  const installed = service.describePrograms().map((program) => ({
    id: program.id,
    title: program.title ?? '',
    steps: program.steps,
    source: 'installed',
    last: latest.get(program.id) ?? null,
  }));
  const known = new Set(installed.map((program) => program.id));
  for (const [programId, run] of latest) {
    if (!programId || known.has(programId)) continue;
    // 只读「最近一次跑过这条工作流」的那份存档：以前为每条存档工作流都从头扫一遍 run 目录，
    // 工作流一多，一次 overview 就要读上千个文件。
    const archived = archivedSteps(ws, programId, [run.runId]);
    installed.push({
      id: programId,
      title: '',
      steps: archived?.program.steps.length ?? 0,
      source: archived ? 'archived' : 'unknown',
      last: run,
    });
  }
  const timeOf = (program) => String(program.last?.startedAt ?? '');
  return installed.sort((a, b) => {
    const byTime = timeOf(b).localeCompare(timeOf(a));
    if (byTime !== 0) return byTime;
    return a.id.localeCompare(b.id);
  });
}

/* ---------------- 静态文件：每次现读、no-cache ---------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

function sendStatic(res, file) {
  try {
    const body = fs.readFileSync(file);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
      'content-length': body.length,
    });
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

function sendJson(res, data, code = 200) {
  const body = Buffer.from(JSON.stringify(data ?? null));
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache', 'content-length': body.length });
  res.end(body);
}

/* ---------------- 一条 SSE：所有工作区的事件都推，页面按当前工作区筛 ---------------- */

const clients = new Set();
function broadcast(payload) {
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try { res.write(line); } catch { clients.delete(res); }
  }
}

const offsets = new Map();
const summarySeen = new Map();

function tailAll() {
  for (const ws of workshops) {
    const runsDir = runsDirOf(ws);
    let dirs = [];
    try { dirs = fs.readdirSync(runsDir).filter((name) => name.startsWith('run-')); } catch { continue; }
    for (const runId of dirs) {
      const dir = path.join(runsDir, runId);
      const eventsFile = path.join(dir, 'logs', 'events.jsonl');
      let stat = null;
      try { stat = fs.statSync(eventsFile); } catch { /* 还没写 */ }
      if (stat) {
        const from = offsets.get(eventsFile) ?? 0;
        if (stat.size > from) {
          let chunk = '';
          try {
            const fd = fs.openSync(eventsFile, 'r');
            const buf = Buffer.alloc(stat.size - from);
            fs.readSync(fd, buf, 0, buf.length, from);
            fs.closeSync(fd);
            chunk = buf.toString('utf8');
          } catch { chunk = ''; }
          offsets.set(eventsFile, stat.size);
          for (const line of chunk.split(String.fromCharCode(10))) {
            if (!line.trim()) continue;
            try { broadcast({ type: 'event', ws: ws.id, runId, event: JSON.parse(line) }); } catch { /* 半行下次再读 */ }
          }
        }
      }
      const summaryFile = path.join(dir, 'logs', 'summary.json');
      try {
        const mtime = fs.statSync(summaryFile).mtimeMs;
        if (summarySeen.get(summaryFile) !== mtime) {
          const first = summarySeen.get(summaryFile) === undefined;
          summarySeen.set(summaryFile, mtime);
          if (!first) broadcast({ type: 'run', ws: ws.id, runId });
        }
      } catch { /* 还没摘要 */ }
    }
  }
}
setInterval(tailAll, 400).unref?.();

/* ---------------- 路由 ---------------- */

function runDirOf(ws, runId) {
  if (!/^run-[A-Za-z0-9._-]+$/.test(runId)) throw new Error('runId 形状不对');
  const runsRoot = runsDirOf(ws);
  const dir = path.join(runsRoot, runId);
  if (!dir.startsWith(runsRoot)) throw new Error('越界');
  return dir;
}

const inputCache = new Map();
function readInputOf(ws, runId) {
  const file = path.join(runDirOf(ws, runId), 'input', 'input.json');
  try {
    const stat = fs.statSync(file);
    const hit = inputCache.get(file);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.value;
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (inputCache.size > 600) inputCache.clear();
    inputCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
    return value;
  } catch {
    return null;
  }
}

// 面板只收小 JSON（运行输入、取消、续跑）。给个上限，别让一个请求把内存吃光。
const BODY_LIMIT = 2 * 1024 * 1024;
async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_LIMIT) {
      const error = new Error(`请求体超过 ${Math.round(BODY_LIMIT / 1024)}KB`);
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    const error = new Error('请求体不是合法 JSON');
    error.statusCode = 400;
    throw error;
  }
}

// 浏览器跨站发起的写请求带 Origin；与本面板 Host 不一致就拒。curl / 脚本没有 Origin，放行。
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || origin === '') return true;
  if (origin === 'null') return false;
  try {
    return new URL(origin).host === String(req.headers.host ?? '');
  } catch {
    return false;
  }
}

async function handleApi(req, url, res) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  if (url.pathname === '/api/workshops' || url.pathname === '/api/console') {
    // 显式刷新顺带把「进程已经没了、没留下 summary」的 run 补成 abandoned；
    // ensureRecovered 一个进程只补一次，长时间开着的面板得靠这个手动补。
    const recover = url.searchParams.get('recover') === '1';
    const rescan = recover || url.searchParams.get('rescan') === '1';
    // 刷新＝重新发现工作区 + 恢复遗留运行。以前只做后者，所以面板运行期间新建的工作区永远不出现，
    // 界面却写着「重新扫一遍目录」。
    let scan;
    try {
      scan = rescan
        ? rebuildWorkshops()
        : {
          total: workshops.length, added: [], removed: [], roots: SCAN_ROOTS, depth: SCAN_DEPTH,
          source: scanInfo.source, single: workshopArg !== '',
        };
    } catch (error) {
      // 重扫时 id 冲突（workshops.json 写重了、哈希撞车）：保留现有工作区列表，把原因报给前端。
      // 不能让它变成 500 白屏——面板还在正常跑，只是这一次扫描没通过。
      const status = error?.code === 'WORKSHOP_ID_CONFLICT' ? 409 : 500;
      sendJson(res, { error: `重新扫描失败：${error?.message ?? error}`, paths: error?.paths ?? [], scan: { total: workshops.length, added: [], removed: [], roots: SCAN_ROOTS, depth: SCAN_DEPTH, source: scanInfo.source, single: workshopArg !== '', failed: true } }, status);
      return true;
    }
    if (recover) {
      for (const ws of workshops) {
        await inWorkshop(ws.id, () => service.recoverRuns(), { reload: false }).catch(() => []);
      }
    }
    const rows = [];
    const recent = [];
    const today = { runs: 0, failed: 0, running: 0 };
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    for (const ws of workshops) {
      const row = { id: ws.id, name: ws.name, path: ws.path, programs: [], programErrors: [], runs: 0, todayRuns: 0, lastStatus: null, lastAt: null };
      try {
        row.runs = recentRunIds(ws, 1000).length;
        // 今日读数要覆盖全天，不能被「最近 8 次」截断：读最近 120 次的摘要。
        const { runs, programs } = await inWorkshop(ws.id, async () => {
          const listed = (await service.listRuns(120)).runs ?? [];
          return { runs: listed, programs: programCatalog(ws, listed) };
        });
        row.programs = programs;
        row.programErrors = ws.programErrors ?? [];
        row.lastStatus = runs[0]?.status ?? null;
        row.lastAt = runs[0]?.startedAt ?? null;
        for (const run of runs) {
          const at = Date.parse(run.startedAt ?? '');
          if (!Number.isFinite(at) || at < startOfDay.getTime()) continue;
          today.runs += 1;
          row.todayRuns += 1;
          if (run.status === 'failed') today.failed += 1;
          if (run.status === 'running') today.running += 1;
        }
        for (const run of runs.slice(0, 8)) {
          recent.push({ ws: ws.id, wsName: ws.name, runId: run.runId, programId: run.programId, status: run.status, steps: (run.steps ?? []).length, startedAt: run.startedAt });
        }
      } catch { /* 读不到就留 0，不拦整页 */ }
      rows.push(row);
    }

    recent.sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')));
    if (url.pathname === '/api/console') {
      sendJson(res, { workshops: rows, recent: recent.slice(0, 12), today, scan });
    } else {
      sendJson(res, { workshops: rows, scan });
    }
    return true;
  }

  if (req.method === 'POST' && parts[1] === 'w' && parts[2]) {
    const wsId = decodeURIComponent(parts[2]);
    const action = parts[3];
    const body = await readJsonBody(req);

    // 新建/改写一条工作流：先按真实编译逻辑检一遍，再落盘（面板不再只能看不能建）
    if (action === 'program' && !parts[4]) {
      const id = String(body.id ?? '').trim();
      if (!/^[A-Za-z0-9._\u4e00-\u9fa5-]{1,64}$/.test(id) || id === '.' || id === '..' || id.includes('..')) {
        sendJson(res, { error: `工作流 id 只能用字母、数字、下划线、中划线、点、汉字，1–64 字：${id}` }, 400);
        return true;
      }
      const steps = Array.isArray(body.steps)
        ? body.steps
        : [{ id: 'read', capability: 'read-file', input: { path: '$input.from' } }];
      const out = await inWorkshop(wsId, async (ws) => {
        // 与运行/预检同一个 validateProgram：非法工作流连文件都不写
        service.validateProgram({ id, steps });
        const dir = path.join(ws.programsDir, id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ title: String(body.title ?? '').trim() || id }, null, 2), 'utf8');
        fs.writeFileSync(path.join(dir, 'program.json'), JSON.stringify({ steps }, null, 2), 'utf8');
        await service.reloadPrograms();
        return { id };
      }, { reload: true });
      sendJson(res, out);
      return true;
    }

    // 归档一条工作流：整目录移到 programs/_archived/<id>-时间，不再出现在工作流列表（文件还在）
    if (action === 'program' && parts[4] && parts[5] === 'archive') {
      const id = decodeURIComponent(parts[4]);
      const out = await inWorkshop(wsId, async (ws) => {
        const dir = path.join(ws.programsDir, id);
        if (!fs.existsSync(dir)) throw new Error(`UNKNOWN_PROGRAM:${id}（只在运行存档里的工作流不能归档）`);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const dest = path.join(ws.programsDir, '_archived', `${id}-${stamp}`);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(dir, dest);
        await service.reloadPrograms();
        return { id, archivedTo: dest };
      }, { reload: true });
      sendJson(res, out);
      return true;
    }

    // 工作区设置：先只存读根（跑运行与预检用），文件放在工作区自己的数据目录
    if (action === 'settings') {
      const out = await inWorkshop(wsId, async (ws) => {
        const readRoots = (Array.isArray(body.readRoots) ? body.readRoots : [])
          .map((item) => String(item ?? '').trim()).filter(Boolean)
          .map((item) => path.resolve(item));
        for (const dir of readRoots) {
          if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`读根不存在或不是目录：${dir}`);
        }
        const file = path.join(ws.dataRoot, 'settings.json');
        fs.mkdirSync(ws.dataRoot, { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ readRoots, savedAt: new Date().toISOString() }, null, 2), 'utf8');
        return { readRoots };
      }, { reload: false });
      sendJson(res, out);
      return true;
    }

    if (action === 'run') {
      const programId = String(body.program ?? '');
      const out = await inWorkshop(wsId, async (ws) => {
        let ref = programId;
        try {
          service.describeProgramOne(programId);
        } catch {
          // 内联工作流没有Workflow文件，按它最近一次运行的存档再跑一次（存档里是当时的完整 steps）
          const archived = archivedSteps(ws, programId);
          if (!archived) throw new Error(`UNKNOWN_PROGRAM:${programId}`);
          ref = archived.program;
        }
        const settings = readWsSettings(ws);
        return service.startRun(ref, body.input ?? {}, settings.readRoots?.length ? { readRoots: settings.readRoots } : {});
      }, { reload: true });
      sendJson(res, { runId: out.runId });
      return true;
    }
    if (action === 'resume') {
      const out = await inWorkshop(wsId, () => service.resumeRun(String(body.runId ?? ''), body.patch ? { patch: body.patch } : {}));
      sendJson(res, { runId: out.runId });
      return true;
    }
    if (action === 'cancel') {
      const out = await inWorkshop(wsId, () => service.cancelRun(String(body.runId ?? '')));
      sendJson(res, out);
      return true;
    }
    sendJson(res, { error: '没有这个动作' }, 404);
    return true;
  }

  if (url.pathname === '/api/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    clients.add(res);
    const timer = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* close 处理 */ } }, 25000);
    timer.unref?.();
    res.on('close', () => { clearInterval(timer); clients.delete(res); });
    return true;
  }

  if (parts[1] !== 'w' || !parts[2]) return false;
  const wsId = decodeURIComponent(parts[2]);
  const rest = parts.slice(3);

  if (rest[0] === 'settings') {
    sendJson(res, await inWorkshop(wsId, async (ws) => {
      const settings = readWsSettings(ws);
      return {
        name: ws.name,
        path: ws.path,
        dataRoot: ws.dataRoot,
        programsDir: ws.programsDir,
        readRoots: settings.readRoots ?? [],
        savedAt: settings.savedAt ?? null,
      };
    }, { reload: false }));
    return true;
  }

  if (rest[0] === 'overview') {
    const reload = url.searchParams.get('refresh') === '1';
    sendJson(res, await inWorkshop(wsId, async (ws) => {
      const runs = await service.listRuns(60);
      return {
        workshop: { id: ws.id, name: ws.name, path: ws.path, dataRoot: ws.dataRoot, programsDir: ws.programsDir },
        scan: { roots: SCAN_ROOTS, depth: SCAN_DEPTH, source: scanInfo.source, single: workshopArg !== '', total: workshops.length },
        programs: programCatalog(ws, runs.runs ?? []),
        programErrors: ws.programErrors ?? [],
        capabilities: service.describeCapabilities(),
        // 每次运行的输入一并带上：前端画对话时不用再为每条运行多要一次接口。
        runs: (runs.runs ?? []).map((run) => ({ ...run, input: readInputOf(ws, run.runId) })),
      };
    }, { reload }));
    return true;
  }

  // 一条工作流的详情：步骤、要人给哪些输入、上次的输入。前端靠这个把 JSON 手写换成表单。
  if (rest[0] === 'program' && rest[1]) {
    const programId = decodeURIComponent(rest[1]);
    sendJson(res, await inWorkshop(wsId, async (ws) => {
      let title = '';
      let steps = [];
      let source = 'installed';
      try {
        const program = service.describeProgramOne(programId);
        title = program.title ?? '';
        steps = program.steps ?? [];
      } catch {
        const archived = archivedSteps(ws, programId);
        if (!archived) throw new Error(`UNKNOWN_PROGRAM:${programId}`);
        title = archived.program.manifest?.title ?? '';
        steps = archived.program.steps ?? [];
        source = 'archived';
      }
      const runs = await service.listRuns(60);
      const latest = (runs.runs ?? []).find((run) => run.programId === programId) ?? null;
      const lastInput = latest ? readInputOf(ws, latest.runId) : null;
      // 执行前预览：与真正跑用的是同一个 validateProgram，不维护第二套校验。
      // 装在工作区的工作流才有编译预览；存档里的只能按当时的步骤跑，没有来源文件可查。
      let preview = null;
      let previewError = null;
      if (source === 'installed') {
        try {
          preview = service.validateProgram(programId);
        } catch (error) {
          previewError = String(error?.message ?? error);
        }
      }
      return {
        id: programId,
        title,
        source,
        steps,
        inputs: describeInputs(steps, lastInput ?? {}, fieldLookup()),
        lastInput: lastInput ?? {},
        lastRunId: latest?.runId ?? null,
        runs: (runs.runs ?? []).filter((run) => run.programId === programId).length,
        preview,
        previewError,
      };
    }, { reload: true }));
    return true;
  }

  if (rest[0] === 'compare') {
    const a = url.searchParams.get('a') ?? '';
    const b = url.searchParams.get('b') ?? '';
    sendJson(res, await inWorkshop(wsId, () => service.compareRuns(a, b), { reload: false }));
    return true;
  }

  if (rest[0] === 'stats') {
    const days = Number(url.searchParams.get('days'));
    sendJson(res, await inWorkshop(wsId, () => service.stats({ days: Number.isFinite(days) ? days : 7 }), { reload: false }));
    return true;
  }

  if (rest[0] === 'run' && rest[1]) {
    // verbose=1 给完整步骤输出：面板要显示成稿全文，不能拿被截到 200 字的摘要顶。
    const verbose = url.searchParams.get('verbose') === '1';
    sendJson(res, await inWorkshop(wsId, (ws) => service.inspectRun(decodeURIComponent(rest[1]), { verbose })));
    return true;
  }

  if (rest[0] === 'input' && rest[1]) {
    await inWorkshop(wsId, async (ws) => {
      try {
        const base = runDirOf(ws, decodeURIComponent(rest[1]));
        const text = fs.readFileSync(path.join(base, 'input', 'input.json'), 'utf8');
        sendJson(res, { input: JSON.parse(text) });
      } catch (error) {
        sendJson(res, { input: null, error: String(error?.message ?? error) });
      }
    });
    return true;
  }

  if (rest[0] === 'raw' && rest[1]) {
    const rel = decodeURIComponent(rest.slice(2).join('/'));
    await inWorkshop(wsId, async (ws) => {
      const base = runDirOf(ws, decodeURIComponent(rest[1]));
      const full = path.resolve(base, rel);
      // 真实路径判断：run 目录里放一个指向外面的链接也带不出去
      if (!isInside(full, base)) { sendJson(res, { error: '越界' }, 400); return; }
      try {
        const text = fs.readFileSync(full, 'utf8');
        sendJson(res, { path: path.relative(base, full).split(path.sep).join('/'), text });
      } catch (error) {
        sendJson(res, { error: String(error?.message ?? error) }, 404);
      }
    });
    return true;
  }

  return false;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${port}`);
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) {
      sendJson(res, { error: '跨站请求被拒' }, 403);
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      const handled = await handleApi(req, url, res);
      if (!handled) sendJson(res, { error: '没有这个接口' }, 404);
      return;
    }
    if (url.pathname.startsWith('/assets/')) {
      const file = path.resolve(PUBLIC, `.${url.pathname}`);
      if (isInside(file, PUBLIC) && sendStatic(res, file)) return;
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    if (sendStatic(res, path.join(PUBLIC, 'index.html'))) return;
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('public/index.html 不见了');
  } catch (error) {
    sendJson(res, { error: String(error?.message ?? error) }, error?.statusCode ?? 500);
  }
});

server.on('error', (error) => {
  // 启动失败说清「怎么办」：最常见的是端口已被占用（面板已经开着）。
  if (error.code === 'EADDRINUSE') {
    console.error(`[panel] 端口 ${port} 已被占用：很可能本面板已经在运行了。`);
    console.error(`  · 直接打开 http://${HOST}:${port} 就能用`);
    console.error(`  · 想开第二个就换端口：node src/panel.mjs --port ${port + 1}`);
  } else if (error.code === 'EACCES') {
    console.error(`[panel] 没有权限监听端口 ${port}：换一个高位端口（--port ${port + 1}）。`);
  } else {
    console.error(`[panel] 监听失败：${error.message}（换端口用 --port <数字>）`);
  }
  console.error(`  · 原始错误：${error.code ?? ''} ${error.message}`.trim());
  process.exit(1);
});

server.listen(port, HOST, () => {
  console.log(`agent-toolkit 面板：http://${HOST}:${port}`);
  for (const ws of workshops) console.log(`  工作区 ${ws.id}：${ws.path}（数据 ${ws.dataRoot}）`);
});
