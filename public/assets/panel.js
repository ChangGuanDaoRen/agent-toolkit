// agent-toolkit 面板前端（2026-12-13 第四版：界面照 my-agent，工作区类比Agent、工作流类比对话）。
// 两屏：
//   /                 工作区总览（照my-agent 控制台：数字卡 + 搜索 + 方框网格 + 最近运行）
//   /w/<工作区>/p/<工作流>  工作区页：侧栏列工作流，中栏是这条工作流的运行记录（一次运行＝一段对话）
// DOM 与 CSS 类名沿用 my-agent（side、side-top、side-item、head、crumb、turn、u-bubble、
// steps、step、result、live、toast），视觉与Agent 页同一套；版面按工作区的实际结构写。
const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

// 状态用词与 my-agent 保持一致：同一件事在两个面板里不能叫两个名字。
// abandoned 是「进程异常退出、没留下摘要」，所以显示成「已中断」而不是「进程没了」。
const STATUS = {
  succeeded: '已完成',
  failed: '失败',
  running: '运行中',
  pending: '等待执行',
  cancelling: '正在停止',
  cancelled: '已取消',
  abandoned: '已中断',
  skipped: '跳过',
};
const STATUS_TITLE = {
  succeeded: '所有步骤都成功',
  failed: '有步骤失败，展开运行记录看失败原因',
  running: '正在跑',
  pending: '已排队，等前面的步骤',
  cancelling: '停止请求已发出，还在收尾',
  cancelled: '这次运行被取消；已完成的步骤保留',
  abandoned: '跑这条运行的进程异常退出，没有留下摘要',
  skipped: '这一步被跳过',
};
const statusText = (status) => STATUS[status] ?? status ?? '—';
const statusTitle = (status) => STATUS_TITLE[status] ?? statusText(status);
const statusDot = (status) => (status === 'running' || status === 'pending' ? 'run'
  : status === 'succeeded' ? 'ok'
    : status === 'failed' ? 'bad' : 'idle');

let workshops = [];
let consoleData = { recent: [], today: { runs: 0, failed: 0, running: 0 } };
let scanInfo = null;      // 后端告诉我们「扫了哪些根、往下几层、是自动发现还是手写清单」
let overview = null;
let programDetail = null;
let wsId = '';
let progId = '';
let timer = null;
let painting = false;
let liveOn = false;
let pinnedRun = '';    // 从「最近运行」点进来的那一次：留在列表里并高亮，直到换工作流
let scrollToRun = false; // 只滚一次；后面的自动刷新不要反复把人拽回同一条

/* 运行记录缓存：一次运行的状态/摘要不重复请求；SSE 报「这条跑完了」时只作废它那一条。 */
const runCache = new Map();
let transcriptRuns = [];
const drafts = new Map();     // progId → { mode, values, json }：切工作流不丢正在填的输入
let isComposing = false;

/* ---------------- 小工具 ---------------- */

function pad(n) { return String(n).padStart(2, '0'); }

function fmtTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const now = new Date();
  const year = date.getFullYear() === now.getFullYear() ? '' : `${date.getFullYear()}-`;
  return `${year}${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fmtRel(iso) {
  const at = Date.parse(iso ?? '');
  if (!Number.isFinite(at)) return '—';
  const diff = Date.now() - at;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}天前`;
  return fmtTime(iso);
}

function fmtMs(ms) {
  if (!Number.isFinite(ms)) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}分${pad(s)}秒`;
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes}字节`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function fmtTokens(usage) {
  const total = usage?.total_tokens ?? usage?.totalTokens;
  if (!Number.isFinite(total)) return '';
  if (total < 1000) return `${total}tokens`;
  return `${(total / 1000).toFixed(1)}k tokens`;
}

function short(value, max = 60) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === undefined) return '';
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

async function api(path) {
  const response = await fetch(path, { headers: { accept: 'application/json' } });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.error) throw new Error(data?.error ?? `HTTP ${response.status}`);
  return data;
}

async function postJson(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.error) throw new Error(data?.error ?? `HTTP ${response.status}`);
  return data;
}

function toast(text) {
  const node = $('toast');
  if (!node) return;
  node.textContent = text;
  node.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.add('hidden'), 2200);
}

async function copyText(text, okText = '已复制') {
  try {
    await navigator.clipboard.writeText(text);
    toast(okText);
  } catch {
    // 剪贴板权限被拒时的退路：选中一段文字让用户自己按 Ctrl+C。
    const area = el('textarea');
    area.value = text;
    area.style.cssText = 'position:fixed;left:-9999px';
    document.body.append(area);
    area.select();
    try { document.execCommand('copy'); toast(okText); } catch { toast('复制失败，请手动选中'); }
    area.remove();
  }
}

/* ---------------- 路由 ---------------- */

function parseRoute() {
  const parts = location.pathname.split('/').filter(Boolean);
  if (parts[0] === 'w' && parts[1]) {
    const run = new URLSearchParams(location.search).get('run') ?? '';
    return {
      ws: decodeURIComponent(parts[1]),
      program: parts[2] === 'p' && parts[3] ? decodeURIComponent(parts[3]) : '',
      run,
    };
  }
  return { ws: '', program: '', run: '' };
}

function go(path) {
  history.pushState(null, '', path);
  closeDrawer();
  refresh({ forceScroll: true });
}

function showPage(frameMode) {
  const consolePage = $('consolePage');
  const framePage = $('framePage');
  if (consolePage) consolePage.hidden = frameMode;
  if (framePage) framePage.hidden = !frameMode;
}

/* ---------------- 工作区总览 ---------------- */

function sameDay(iso) {
  const date = new Date(iso ?? '');
  if (Number.isNaN(date.getTime())) return false;
  const now = new Date();
  return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
}

// 面板进程可能是旧版（/api/console 返回的是工作流数量而不是数组）：
// 前端不能因此整页崩，读到什么就按什么画。
function programsOf(ws) {
  return Array.isArray(ws?.programs) ? ws.programs : [];
}

function renderStats() {
  const box = $('stats');
  if (!box) return;
  const programCount = new Set(workshops.flatMap((ws) => programsOf(ws).map((program) => program.id))).size;
  const running = consoleData.today?.running ?? 0;
  const failed = consoleData.today?.failed ?? 0;
  box.innerHTML = `
    <div class="stat"><div class="n">${workshops.length}</div><div class="l">工作区</div></div>
    <div class="stat"><div class="n">${programCount}</div><div class="l">工作流</div></div>
    <div class="stat${running ? ' ok' : ''}"><div class="n">${consoleData.today?.runs ?? 0}</div><div class="l">今日运行${running ? `（${running} 在跑）` : ''}</div></div>
    <div class="stat${failed ? ' bad' : ''}"><div class="n">${failed}</div><div class="l">今日失败</div></div>`;
}

function renderCards() {
  const grid = $('members');
  if (!grid) return;
  grid.innerHTML = '';
  const hint = $('wsHint');
  if (hint) hint.textContent = `${workshops.length} 个工作区 · 点方框进入`;
  if (!workshops.length) {
    const empty = el('div', 'empty-note');
    empty.append(document.createTextNode('没有找到工作区。一个工作区＝一个有 .agent-toolkit 目录（或 data/runs、programs/）的项目目录。'));
    if (scanInfo && !scanInfo.single) {
      empty.append(el('div', 'hint', `当前扫描根：${(scanInfo.roots ?? []).join('、')}（往下 ${scanInfo.depth ?? 3} 层）`));
      empty.append(el('div', 'hint', '要加入别的目录：设环境变量 AGENT_TOOLKIT_SCAN_ROOTS（分号分隔多个根），或在项目根写 workshops.json 列清单，然后点「刷新」。'));
    }
    grid.append(empty);
    return;
  }
  for (const ws of workshops) {
    const programs = programsOf(ws);
    // 卡片用 div + role：里面要放可点的工作流 chip，button 里嵌 button 是无效结构。
    const card = el('div', 'member-card');
    card.dataset.ws = ws.id;
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.title = `${ws.path}（点击进入）`;

    const top = el('div', 'top');
    top.append(el('span', `dot ${statusDot(ws.lastStatus)}`),
      el('span', '', ws.lastStatus ? (ws.lastStatus === 'running' ? '运行中' : `上次${statusText(ws.lastStatus)}`) : '还没跑过'),
      el('span', 'grow'),
      el('span', 'badge', ws.todayRuns ? `今日 ${ws.todayRuns} 次` : '今日 0 次'));
    const tagLine = el('div', 'tagline');
    for (const program of programs.slice(0, 3)) {
      const chip = el('button', 'chip', program.id);
      chip.type = 'button';
      chip.title = `直接打开 ${program.id}（${program.steps} 步）`;
      chip.onclick = (event) => {
        event.stopPropagation();
        go(`/w/${encodeURIComponent(ws.id)}/p/${encodeURIComponent(program.id)}`);
      };
      tagLine.append(chip);
    }
    if (programs.length > 3) tagLine.append(el('span', 'chip more', `+${programs.length - 3}`));
    const rows = el('div', 'rows');
    const row = el('div', 'row');
    row.append(el('span', '', `工作流 ${programs.length} 条 · 运行 ${ws.runs ?? 0} 次`),
      el('span', '', ws.lastAt ? `最近 ${fmtRel(ws.lastAt)}` : '没有记录'));
    rows.append(row);

    card.append(top, el('div', 'name', ws.name), el('div', 'path', ws.path), tagLine, rows);
    card.onclick = () => go(`/w/${encodeURIComponent(ws.id)}`);
    card.onkeydown = (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      card.click();
    };
    grid.append(card);
  }
}

function renderFeed() {
  const box = $('feed');
  if (!box) return;
  box.innerHTML = '';
  const recent = consoleData.recent ?? [];
  if (!recent.length) {
    box.append(el('div', 'empty-note', '还没有任何运行记录。挑一个工作区进去跑一次。'));
    return;
  }
  for (const run of recent) {
    const item = el('button', 'feed-item');
    item.type = 'button';
    item.append(el('span', 'who', run.wsName ?? run.ws));
    const what = el('span', 'what');
    what.append(el('span', `pid${run.programId ? '' : ' muted'}`, run.programId ?? '（内联工作流）'));
    what.append(el('span', 'sp', '·'), el('span', `dot ${statusDot(run.status)}`), el('span', '', statusText(run.status)));
    what.append(el('span', 'sp', '·'), el('span', '', `${run.steps} 步`));
    item.append(what, el('span', 'when', fmtRel(run.startedAt)));
    item.onclick = () => go(`/w/${encodeURIComponent(run.ws)}${run.programId ? `/p/${encodeURIComponent(run.programId)}` : ''}${run.runId ? `?run=${encodeURIComponent(run.runId)}` : ''}`);
    box.append(item);
  }
}

function renderRuntime() {
  const box = $('runtime');
  if (!box) return;
  box.innerHTML = '';
  const grid = el('div', 'runtime-grid');
  const item = (key, value) => {
    const cell = el('div', 'runtime-item');
    cell.append(el('div', 'k', key), el('div', 'v', value));
    grid.append(cell);
  };
  const totalRuns = workshops.reduce((sum, ws) => sum + (ws.runs ?? 0), 0);
  item('面板', location.host);
  item('工作区', `${workshops.length} 个 · ${totalRuns} 次运行`);
  item('今日', `${consoleData.today?.runs ?? 0} 次运行`);
  item('今日失败', `${consoleData.today?.failed ?? 0} 次`);
  box.append(grid);

  // 扫描范围要说清楚：默认只扫仓库自身与桌面，不是「整块盘」。想加目录得改配置。
  const note = el('div', 'note');
  if (scanInfo?.single) {
    note.textContent = '单工作区模式（启动时给了 --workshop）：只显示这一个工作区，刷新也不会扩成全部。';
  } else if (scanInfo?.source === 'custom') {
    note.textContent = '工作区清单来自项目根的 workshops.json（手写清单优先于自动扫描）。';
  } else if (scanInfo) {
    const roots = (scanInfo.roots ?? []).map((item) => String(item));
    note.textContent = `扫描根：${roots.join('、') || '（无）'} · 往下 ${scanInfo.depth ?? 3} 层`;
    note.title = '默认只扫仓库自身与桌面。要加入别的目录：设环境变量 AGENT_TOOLKIT_SCAN_ROOTS（分号分隔多个根），或在项目根写 workshops.json 列清单，然后点刷新。';
  }
  if (note.textContent) box.append(note);
  const errors = workshops.flatMap((ws) => (ws.programErrors ?? []).map((entry) => `${ws.name}/${entry.program}：${entry.error}`));
  if (errors.length) {
    const warn = el('div', 'warn', `有 ${errors.length} 个工作流装不上（改了程序文件但没通过校验）：${errors.slice(0, 3).join('；')}`);
    box.append(warn);
  }
}

/* 搜索：工作区与工作流都在一个索引里，工作区名命中也要能搜到（上一版只搜工作流，没有工作流的工作区永远搜不到）。 */
function renderSearchHits(query) {
  const hits = $('searchHits');
  if (!hits) return;
  hits.innerHTML = '';
  const q = query.trim().toLowerCase();
  if (!q) { hits.classList.add('hidden'); return; }
  const found = [];
  for (const ws of workshops) {
    const inWs = ws.name.toLowerCase().includes(q) || String(ws.path).toLowerCase().includes(q);
    if (inWs) found.push({ kind: '工作区', title: ws.name, sub: ws.path, path: `/w/${encodeURIComponent(ws.id)}` });
    for (const program of programsOf(ws)) {
      if (program.id.toLowerCase().includes(q) || inWs) {
        found.push({ kind: '工作流', title: program.id, sub: `${ws.name} · ${program.steps} 步${program.source === 'archived' ? ' · 按存档' : ''}`, path: `/w/${encodeURIComponent(ws.id)}/p/${encodeURIComponent(program.id)}` });
      }
    }
  }
  for (const hit of found.slice(0, 30)) {
    const row = el('button', 'search-hit');
    row.type = 'button';
    row.append(el('span', 'kind', hit.kind), el('span', 't', hit.title), el('span', 's', hit.sub));
    row.onclick = () => { $('search').value = ''; go(hit.path); };
    hits.append(row);
  }
  if (!found.length) hits.append(el('div', 'empty-note', '没有匹配的工作区或工作流'));
  hits.classList.remove('hidden');
}

function wireConsole() {
  const refreshBtn = $('consoleRefresh');
  if (refreshBtn) {
    // 刷新要真的重扫：请求带 recover=1&rescan=1，后端重新发现工作区再回来；
    // 按钮本身在等待期间变灰并改字，人一眼能看出「按到了、在扫」。
    refreshBtn.onclick = async () => {
      if (refreshBtn.disabled) return;
      refreshBtn.disabled = true;
      const label = refreshBtn.textContent;
      refreshBtn.textContent = '扫描中…';
      try {
        await refresh({ hard: true, announce: true });
      } finally {
        refreshBtn.disabled = false;
        refreshBtn.textContent = label;
      }
    };
  }
  const search = $('search');
  if (!search) return;
  search.oninput = () => renderSearchHits(search.value);
  search.onkeydown = (event) => {
    if (event.key !== 'Escape') return;
    search.value = '';
    renderSearchHits('');
  };
}

/* ---------------- 侧栏 ---------------- */

function itemMenu(anchor, actions) {
  document.querySelectorAll('.menu-pop').forEach((node) => node.remove());
  const pop = el('div', 'menu-pop');
  const rect = anchor.getBoundingClientRect();
  const top = Math.min(rect.bottom + 4, window.innerHeight - 16 - actions.length * 32);
  pop.style.left = `${Math.round(Math.min(rect.left, window.innerWidth - 168))}px`;
  pop.style.top = `${Math.round(Math.max(8, top))}px`;
  for (const [label, run] of actions) {
    const button = el('button', '', label);
    button.onclick = () => { pop.remove(); run(); };
    pop.append(button);
  }
  const close = (event) => {
    if (pop.contains(event.target)) return;
    pop.remove();
    document.removeEventListener('click', close);
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (event) => {
    if (event.key !== 'Escape') return;
    pop.remove();
    document.removeEventListener('click', close);
    document.removeEventListener('keydown', onKey);
  };
  setTimeout(() => { document.addEventListener('click', close); document.addEventListener('keydown', onKey); }, 0);
  document.body.append(pop);
}

function renderSide() {
  const side = $('side');
  if (!side) return;
  const prevScroll = side.querySelector('.side-list')?.scrollTop ?? 0;
  side.innerHTML = '';
  const wsName = overview?.workshop?.name ?? wsId;
  const top = el('div', 'side-top');
  top.append(el('div', 'mark', wsName.slice(0, 1)));
  const who = el('div', 'who');
  const nameNode = el('div', 'n', wsName);
  nameNode.title = wsName;
  const pathNode = el('div', 'm', overview?.workshop?.path ?? '');
  pathNode.title = overview?.workshop?.path ?? '';
  who.append(nameNode, pathNode);
  top.append(who);
  side.append(top);

  const programs = overview?.programs ?? [];
  const installed = programs.filter((program) => program.source === 'installed').length;
  const archived = programs.length - installed;
  const label = el('div', 'side-label');
  label.append(el('span', '', '工作流'), el('span', 'n', String(programs.length)));
  const add = el('button', 'side-add', '＋ 新建');
  add.type = 'button';
  add.title = '新建一条工作流（写到这个工作区的 programs/ 下）';
  add.onclick = () => programModal();
  label.append(add);
  side.append(label);

  const list = el('div', 'side-list');
  if (!programs.length) list.append(el('div', 'empty-note', '这个工作区还没有工作流'));
  for (const program of programs) {
    const row = el('div', `side-item${program.id === progId ? ' on' : ''}`);
    row.dataset.pid = program.id;
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.append(el('span', 't', program.id));
    if (program.source !== 'installed') {
      const tag = el('span', 'arc', '档');
      tag.title = '只在运行存档里：按当时的步骤重跑';
      row.append(tag);
    }
    row.title = `${program.id} · ${program.steps} 步 · ${program.last ? `${statusText(program.last.status)} ${fmtRel(program.last.startedAt)}` : '还没跑过'}${program.source === 'archived' ? ' · 按存档运行' : ''}`;
    if (program.last) row.append(el('span', `dot ${statusDot(program.last.status)}`));
    const more = el('button', 'more', '⋯');
    more.type = 'button';
    more.title = '更多：跑一次（不带输入）、复制工作流 id';
    more.onclick = (event) => {
      event.stopPropagation();
      itemMenu(more, [
        ['跑一次（不带输入）', () => runEmpty(program.id)],
        ['复制工作流 id', () => copyText(program.id, '工作流 id 已复制')],
        ...(program.source === 'installed' ? [['归档工作流', () => archiveProgram(program.id)]] : []),
      ]);
    };
    row.append(more);
    row.onclick = () => {
      if (program.id === progId) return;
      go(`/w/${encodeURIComponent(wsId)}/p/${encodeURIComponent(program.id)}`);
    };
    row.onkeydown = (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      row.click();
    };
    list.append(row);
  }
  list.scrollTop = prevScroll;
  side.append(list);

  const foot = el('div', 'side-foot');
  foot.append(el('div', '', `${installed} 条Workflow${archived ? ` · ${archived} 条存档` : ''} · ${overview?.runs?.length ?? 0} 次运行`));
  const root = el('div', 'mono', overview?.workshop?.dataRoot ?? '');
  root.title = overview?.workshop?.dataRoot ?? '';
  foot.append(root);
  side.append(foot);
}

/* ---------------- 工作流与工作区操作 ---------------- */

function modal(title, bodyNodes, actions, { guard } = {}) {
  const mask = el('div', 'modal-mask');
  const box = el('div', 'modal-box');
  // guard() 返回 false 就不关：填了一半的表单不能被一次误点清空。
  const dismiss = () => {
    if (guard && guard() === false) return;
    mask.remove();
  };
  const head = el('div', 'modal-head');
  head.append(el('div', 'modal-title', title));
  const close = el('button', 'modal-x', '×');
  close.type = 'button';
  close.title = '关闭';
  close.onclick = () => dismiss();
  head.append(close);
  box.append(head);
  for (const node of bodyNodes) box.append(node);
  const foot = el('div', 'modal-foot');
  for (const [label, run, primary] of actions) {
    const button = el('button', `btn${primary ? ' primary' : ''}`, label);
    button.type = 'button';
    button.onclick = () => run(mask, button);
    foot.append(button);
  }
  box.append(foot);
  mask.append(box);
  mask.onclick = (event) => { if (event.target === mask) dismiss(); };
  document.body.append(mask);
  setTimeout(() => box.querySelector('input, textarea')?.focus(), 30);
  return mask;
}

function field(label, value, { multiline = false, placeholder = '' } = {}) {
  const wrap = el('label', 'modal-field');
  wrap.append(el('span', '', label));
  const input = multiline ? el('textarea') : el('input');
  input.value = value ?? '';
  if (placeholder) input.placeholder = placeholder;
  if (multiline) input.rows = 10;
  wrap.append(input);
  return { wrap, input };
}

const PROGRAM_EXAMPLE = [
  [
    { id: 'read', capability: 'read-file', input: { path: '$input.from' } },
    { id: 'save', capability: 'write-file', input: { path: 'out.txt', base64: '$steps.read.output.base64' } },
  ],
];

function programModal() {
  const id = field('工作流 id', '', { placeholder: '例如 pelican-draw，会写成 programs/<id>/' });
  const title = field('标题（可选）', '', { placeholder: '给人看的名字' });
  const steps = field('步骤（JSON 数组；保存时自动校验）', JSON.stringify(PROGRAM_EXAMPLE[0], null, 2), { multiline: true });

  // 说明放在输入框下面：字段名、引用写法、校验时机一次讲清，省得去翻文档。
  const help = el('div', 'field-note');
  help.append(document.createTextNode('每步三个字段：'));
  help.append(el('span', 'mono', 'id'));
  help.append(document.createTextNode('（这一步的名字，后面用它引用输出）、'));
  help.append(el('span', 'mono', 'capability'));
  help.append(document.createTextNode('（动作名，例如 read-file、write-file、draft）、'));
  help.append(el('span', 'mono', 'input'));
  help.append(document.createTextNode('（这一步的输入）。引用写法：'));
  help.append(el('span', 'mono', '$input.字段'));
  help.append(document.createTextNode(' 取这次运行的输入，'));
  help.append(el('span', 'mono', '$steps.前面步骤id.output.字段'));
  help.append(document.createTextNode(' 取上游输出；步骤只能引用它前面的步骤。保存时后端会用与运行相同的校验过一遍，不合法就不落盘。'));

  const errBox = el('div', 'errbox hidden');
  const showError = (message) => {
    errBox.innerHTML = '';
    const text = String(message ?? '');
    const first = text.split(String.fromCharCode(10))[0];
    errBox.append(el('div', 'head', '没建成，先改这里'));
    errBox.append(el('div', 'msg', first));
    const rest = text.split(String.fromCharCode(10)).slice(1).join(String.fromCharCode(10)).trim();
    if (rest) errBox.append(el('pre', '', rest));
    errBox.append(el('div', 'hint', '错误里带着 steps[i]，i 从 0 数：先看那一步的 capability 和 $steps 引用是否指向前面的步骤。'));
    errBox.classList.remove('hidden');
    steps.input.focus();
  };

  const dirty = () => {
    const typed = id.input.value.trim() !== '' || title.input.value.trim() !== '' || steps.input.value.trim() !== JSON.stringify(PROGRAM_EXAMPLE[0], null, 2).trim();
    if (typed && !confirm('工作流还没创建，关掉就没了。确定关闭？')) return false;
    return true;
  };
  modal('新建工作流', [id.wrap, title.wrap, steps.wrap, help, errBox], [
    ['取消', (mask) => { if (dirty()) mask.remove(); }],
    ['创建', async (mask, button) => {
      errBox.classList.add('hidden');
      let parsed = null;
      try {
        parsed = JSON.parse(steps.input.value);
      } catch (error) {
        showError(`步骤不是合法 JSON：${error.message}`);
        return;
      }
      if (!Array.isArray(parsed)) { showError('步骤要是一个 JSON 数组（外面那对方括号）'); return; }
      if (!parsed.length) { showError('至少要有一个步骤'); return; }
      const bad = parsed.findIndex((step) => !step || typeof step !== 'object' || typeof step.capability !== 'string' || step.capability === '');
      if (bad >= 0) {
        showError(`steps[${bad}] 缺少 capability：每一步都要写清用哪个动作（例如 {"id":"read","capability":"read-file","input":{...}}）`);
        return;
      }
      button.disabled = true;
      try {
        const out = await postJson(`/api/w/${encodeURIComponent(wsId)}/program`, { id: id.input.value.trim(), title: title.input.value.trim(), steps: parsed });
        mask.remove();
        toast(`已新建 ${out.id}`);
        await refresh({ hard: true });
        go(`/w/${encodeURIComponent(wsId)}/p/${encodeURIComponent(out.id)}`);
      } catch (error) {
        showError(error.message);
        button.disabled = false;
      }
    }, true],
  ], { guard: dirty });
}

async function archiveProgram(programId) {
  if (!confirm(`归档工作流「${programId}」？\n\n目录会移到工作流目录的 _archived/ 下，运行存档不受影响。`)) return;
  try {
    const out = await postJson(`/api/w/${encodeURIComponent(wsId)}/program/${encodeURIComponent(programId)}/archive`, {});
    toast(`已归档到 ${out.archivedTo}`);
    if (programId === progId) go(`/w/${encodeURIComponent(wsId)}`);
    else await refresh({ hard: true });
  } catch (error) {
    toast(`归档失败：${error.message}`);
  }
}

async function settingsModal() {
  let data;
  try {
    data = await api(`/api/w/${encodeURIComponent(wsId)}/settings`);
  } catch (error) {
    toast(`读设置失败：${error.message}`);
    return;
  }
  const info = el('div', 'modal-note');
  info.textContent = `工作区 ${data.name} · ${data.path} · 程序目录 ${data.programsDir}`;
  const roots = field('读根（一行一个目录；留空表示不额外限制）', (data.readRoots ?? []).join(String.fromCharCode(10)), { multiline: true });
  modal('工作区设置', [info, roots.wrap], [
    ['取消', (mask) => mask.remove()],
    ['保存', async (mask, button) => {
      button.disabled = true;
      try {
        await postJson(`/api/w/${encodeURIComponent(wsId)}/settings`, { readRoots: roots.input.value.split(String.fromCharCode(10)).map((item) => item.trim()).filter(Boolean) });
        mask.remove();
        toast('已保存工作区设置');
        await refresh({ hard: false });
      } catch (error) {
        toast(`保存失败：${error.message}`);
        button.disabled = false;
      }
    }, true],
  ]);
}

/* ---------------- 头部 ---------------- */

function renderHead() {
  const head = $('head');
  if (!head) return;
  head.innerHTML = '';
  const titles = el('div', 'titles');
  const back = el('button', 'crumb back', '← 工作区控制台');
  back.onclick = () => go('/');
  const wsName = overview?.workshop?.name ?? wsId;
  const crumbWs = el('span', 'crumb', wsName);
  crumbWs.title = overview?.workshop?.path ?? '';
  const crumbPid = el('span', 'crumb now pid', progId || '工作流');
  crumbPid.title = progId;
  titles.append(back, el('span', 'sep', '/'), crumbWs, el('span', 'sep', '/'), crumbPid);
  head.append(titles);

  const acts = el('div', 'acts');
  const menu = el('button', 'menu-btn', '☰');
  menu.title = '工作流列表';
  menu.onclick = () => toggleDrawer();
  const settingsBtn = el('button', 'pill', '设置');
  settingsBtn.title = '工作区设置：路径、读根';
  settingsBtn.onclick = () => settingsModal();
  const refreshBtn = el('button', 'pill', '刷新');
  refreshBtn.title = '重扫目录、重装工作流表，并补上进程已消失的运行';
  refreshBtn.onclick = () => refresh({ hard: true });
  acts.append(menu, settingsBtn, refreshBtn);
  head.append(acts);
}

/* ---------------- 实时区 ---------------- */

function runningRunOf(programId) {
  return (overview?.runs ?? []).find((run) => run.programId === programId && (run.status === 'running' || run.status === 'pending')) ?? null;
}

function currentStepOf(summary) {
  const steps = summary?.steps ?? [];
  const at = steps.findIndex((step) => step.status === 'running');
  if (at >= 0) return { step: steps[at], index: at + 1, total: steps.length };
  const done = steps.filter((step) => step.status === 'succeeded' || step.status === 'skipped').length;
  return { step: null, index: Math.min(done + 1, steps.length || 1), total: steps.length };
}

function renderLive() {
  const live = $('live');
  if (!live) return;
  live.innerHTML = '';
  const running = progId ? runningRunOf(progId) : null;
  const summary = running ? runCache.get(running.runId) ?? null : null;
  const row1 = el('div', 'row1');
  const row2 = el('div', 'row2');

  if (running) {
    const { step, index, total } = currentStepOf(summary);
    row1.append(el('span', 'dot run'));
    const txt = el('span', 'txt');
    txt.append(el('b', '', progId), document.createTextNode(` · 第 ${index}/${total} 步`));
    if (step) txt.append(document.createTextNode(` ${step.id}（${step.capability}）`));
    row1.append(txt);
    const started = Date.parse(summary?.startedAt ?? running.startedAt ?? '');
    if (Number.isFinite(started)) {
      const elapsed = el('span', '', `· 已跑 ${fmtMs(Date.now() - started)}`);
      elapsed.id = 'liveElapsed';
      row1.append(elapsed);
    }
    live.classList.remove('bad');
  } else if (overview) {
    const programs = overview.programs ?? [];
    const entry = programs.find((program) => program.id === progId);
    const last = entry?.last ?? null;
    row1.append(el('span', `dot ${last ? statusDot(last.status) : 'idle'}`));
    const txt = el('span', 'txt');
    txt.append(el('b', '', progId || '（未选工作流）'));
    if (last) {
      txt.append(document.createTextNode(` · 最近一次${statusText(last.status)} ${fmtRel(last.startedAt)}`));
    } else if (progId) {
      txt.append(document.createTextNode(' · 还没跑过'));
    }
    row1.append(txt);
    live.classList.toggle('bad', last?.status === 'failed' || last?.status === 'abandoned');
  }
  live.append(row1);

  if (overview) {
    const pathText = overview.workshop?.path ?? '';
    const programRuns = (overview.runs ?? []).filter((run) => run.programId === progId).length;
    row2.append(el('span', '', pathText));
    row2.append(el('span', 'sp', '·'));
    row2.append(el('span', '', `${programRuns} 次运行`));
    row2.append(el('span', 'grow'));
    row2.append(el('span', '', liveOn ? '实时' : '断线，正在重连…'));
  }
  live.append(row2);
}

function paintElapsed() {
  const node = $('liveElapsed');
  if (!node) return;
  const running = progId ? runningRunOf(progId) : null;
  if (!running) return;
  const started = Date.parse(running.startedAt ?? '');
  if (Number.isFinite(started)) node.textContent = `· 已跑 ${fmtMs(Date.now() - started)}`;
}

/* ---------------- 正文：一次运行＝一段对话 ---------------- */

/* 展开过完整输入的运行：刷新会重画 DOM，状态记在这里才不会一刷新就折回去。 */
const expandedInputs = new Set();

/** 一个输入值的摘要：长文本给前后片段与字数，数组给项数，对象给字段数。 */
function inputSummaryOf(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') {
    const flat = value.replace(/\s+/g, ' ').trim();
    if (flat.length <= 90) return flat;
    return `${flat.slice(0, 54)}…${flat.slice(-26)}（共 ${value.length} 字）`;
  }
  if (Array.isArray(value)) return `数组 · ${value.length} 项`;
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    return `对象 · ${keys.length} 个字段${keys.length ? `（${keys.slice(0, 4).join('、')}${keys.length > 4 ? '…' : ''}）` : ''}`;
  }
  return String(value);
}

/** 这个值值不值得「展开看全文」：短字符串与标量没必要多一次点击。 */
function inputNeedsExpand(value) {
  if (typeof value === 'string') return value.length > 90 || value.includes('\n');
  return Array.isArray(value) || (value !== null && typeof value === 'object');
}

function fullInputText(input) {
  if (input === null || input === undefined) return '';
  if (typeof input !== 'object') return String(input);
  return JSON.stringify(input, null, 2);
}

/**
 * 运行输入：默认只给字段名 + 摘要。
 * 以前把每个字段的完整值直接铺开，一段长文/大 JSON 能把整段历史顶下去。
 * 完整内容还在磁盘上，点「查看完整输入」才渲染，且不改变滚动位置（不调用 scrollToBottom）。
 */
function paintInputBubble(bubble, input, runId) {
  bubble.innerHTML = '';
  const entries = input && typeof input === 'object' ? Object.entries(input) : [];
  if (!entries.length) {
    bubble.append(el('span', 'empty', '（没有输入，直接跑）'));
    return;
  }
  const expanded = expandedInputs.has(runId);
  for (const [key, value] of entries) {
    const kv = el('div', 'kv');
    kv.append(el('span', 'k', key));
    const text = expanded ? (typeof value === 'string' ? value : JSON.stringify(value, null, 2)) : inputSummaryOf(value);
    const v = el('span', 'v', text);
    if (expanded) v.classList.add('full');
    kv.append(v);
    bubble.append(kv);
  }
  if (entries.some(([, value]) => inputNeedsExpand(value))) {
    const toggle = el('button', 'copy-btn', expanded ? '收起完整输入' : '查看完整输入');
    toggle.type = 'button';
    toggle.title = expanded ? '只留字段名与摘要' : '展开每个字段的完整内容（原始输入仍保存在运行目录里）';
    toggle.onclick = () => {
      if (expanded) expandedInputs.delete(runId);
      else expandedInputs.add(runId);
      paintInputBubble(bubble, input, runId);
    };
    bubble.append(toggle);
  }
}

function inputBubble(input, runId = '') {
  const row = el('div', 'u-row');
  const stack = el('div', 'u-stack');
  const bubble = el('div', 'u-bubble');
  paintInputBubble(bubble, input, runId);
  stack.append(bubble);
  row.append(stack);
  return row;
}

function stepRow(step, index) {
  const wrap = el('details', 'step');
  const summary = el('summary');
  const dotClass = step.status === 'failed' ? 'bad' : step.status === 'succeeded' ? 'ok' : step.status === 'running' ? 'run' : 'idle';
  summary.append(el('span', 'idx', String(index).padStart(2, '0')));
  summary.append(el('span', 'name', String(step.id ?? '')));
  if (step.capability && step.capability !== step.id) summary.append(el('span', 'cap', String(step.capability)));
  if (step.mapped === true) summary.append(el('span', 'arg', `×${step.count ?? '?'} 项`));
  if (step.attempts > 1) summary.append(el('span', 'arg', `试了 ${step.attempts} 次`));
  summary.append(el('span', 'grow'));
  summary.append(el('span', `dot ${dotClass}`));
  if (step.durationMs !== undefined && step.durationMs !== null) summary.append(el('span', 'tag', fmtMs(step.durationMs)));
  summary.append(el('span', `tag${step.status === 'failed' ? ' bad' : step.status === 'running' ? ' run' : ''}`, statusText(step.status)));
  wrap.append(summary);
  if (step.progress && step.progress.total > 0) {
    const p = step.progress;
    const line = el('div', 'hint', `已完成 ${p.done}/${p.total}（成功 ${p.succeeded}，失败 ${p.failed}${p.running ? `，正在跑 ${p.running}` : ''}）`);
    wrap.append(line);
  }
  if (step.error) wrap.append(el('pre', '', String(step.error)));
  if (Array.isArray(step.elementErrors) && step.elementErrors.length) {
    const box = el('details');
    box.append(el('summary', 'hint', `失败的元素：${step.elementErrors.length} 个`));
    box.append(el('pre', '', step.elementErrors.map((item) => `#${item.index} ${item.error ?? item.code ?? ''}`).join(String.fromCharCode(10))));
    wrap.append(box);
  }
  if (step.input !== undefined) {
    const box = el('details');
    box.append(el('summary', 'hint', '这一步的输入'), el('pre', '', JSON.stringify(step.input, null, 2)));
    wrap.append(box);
  }
  if (step.output !== undefined) {
    const box = el('details');
    const head = step.output?.elided ? `输出 ${fmtBytes(step.output.bytes)}（存到 logs 里）` : '这一步的输出';
    box.append(el('summary', 'hint', head), el('pre', '', JSON.stringify(step.output, null, 2)));
    wrap.append(box);
  }
  return wrap;
}

/** 把一串步骤里最值得人看的那份输出挑出来：正文 > 结构化数据 > 最后一步。
 *  读写文件那三步（read-file、write-file、promote-file）不进成品区：它们的产物由下面
 *  那一行「交付文件、暂存文件」交代，把 base64 塞进成品区只是噪声。
 *  文本类能力的大输出（超过 2KB 落盘的）允许点开再取。 */
const TEXT_CAPS = new Set(['draft', 'extract', 'judge', 'fill-template', 'merge-text', 'slice-text', 'replace-text', 'strip-fence', 'split-lines', 'decode-text', 'draw', 'animate']);
const FILE_CAPS = new Set(['read-file', 'write-file', 'promote-file']);
function readableResult(steps) {
  const ok = steps.filter((step) => step.status === 'succeeded' && step.output && typeof step.output === 'object');
  const regular = ok.filter((step) => !FILE_CAPS.has(step.capability));
  const textStep = [...regular].reverse().find((step) => typeof step.output.text === 'string' && step.output.text.trim() !== '');
  if (textStep) {
    const text = textStep.output.text;
    const svg = /^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(text);
    return { kind: svg ? 'svg' : 'text', value: text, step: textStep };
  }
  const dataStep = [...regular].reverse().find((step) => step.output.data !== undefined);
  if (dataStep) return { kind: 'json', value: dataStep.output.data, step: dataStep };
  const elided = [...steps].reverse().find((step) => step.status === 'succeeded' && step.output?.elided && TEXT_CAPS.has(step.capability));
  if (elided) return { kind: 'elided', value: elided.output, step: elided };
  const last = [...regular].reverse()[0];
  return last ? { kind: 'json', value: last.output, step: last } : null;
}

function svgDataUri(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

function resultBlock(run, steps) {
  const picked = readableResult(steps);
  if (!picked) return null;
  const box = el('div', 'result');
  const head = el('div', 'result-head');
  const label = picked.kind === 'svg' ? '成品（矢量图）' : picked.kind === 'elided' ? '成品（大文件）' : picked.kind === 'text' ? '成品' : '步骤输出';
  head.append(el('span', '', label));
  head.append(el('span', '', `· 第 ${picked.step.id} 步`));
  if (steps.length) {
    const okCount = steps.filter((step) => step.status === 'succeeded').length;
    head.append(el('span', '', `· ${okCount}/${steps.length} 步成功`));
  }
  head.append(el('span', 'grow'));
  const copy = el('button', 'copy-btn', '复制结果');
  copy.type = 'button';
  copy.onclick = () => {
    const text = picked.kind === 'text' || picked.kind === 'svg' ? picked.value : JSON.stringify(picked.value, null, 2);
    copyText(text, '结果已复制');
  };
  head.append(copy);
  box.append(head);

  if (picked.kind === 'text') {
    box.append(el('div', 'result-body text', picked.value));
  } else if (picked.kind === 'svg') {
    const body = el('div', 'result-body');
    const image = el('img');
    image.alt = '成品预览';
    image.src = svgDataUri(picked.value);
    body.append(image);
    box.append(body);
  } else if (picked.kind === 'elided') {
    const body = el('div', 'result-body');
    const button = el('button', 'btn sm', `读取完整输出（${fmtBytes(picked.value.bytes)}）`);
    button.onclick = async () => {
      button.disabled = true;
      try {
        const data = await api(`/api/w/${encodeURIComponent(wsId)}/raw/${encodeURIComponent(run.runId)}/${encodeURIComponent(picked.value.ref)}`);
        const raw = JSON.parse(data.text);
        // 落盘的形状是 { output: ... }（runner 的 hydrateOutput 也按这个读回）
        const parsed = raw && typeof raw === 'object' && raw.output !== undefined ? raw.output : raw;
        const text = typeof parsed?.text === 'string' ? parsed.text : JSON.stringify(parsed, null, 2);
        const isSvg = /^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(text);
        body.innerHTML = '';
        body.className = 'result-body';
        if (isSvg) {
          const image = el('img');
          image.alt = '成品预览';
          image.src = svgDataUri(text);
          body.append(image);
        } else {
          body.className = 'result-body text';
          body.textContent = text;
        }
        head.firstElementChild.textContent = isSvg ? '成品（矢量图）' : '成品（大文件）';
      } catch (error) {
        button.disabled = false;
        toast(`取不到：${error.message}`);
      }
    };
    body.append(button);
    box.append(body);
  } else {
    const body = el('div', 'result-body');
    body.append(el('pre', '', JSON.stringify(picked.value, null, 2)));
    box.append(body);
  }
  return box;
}

function deliverRow(steps) {
  const deliver = [...steps].reverse().find((step) => step.output && typeof step.output === 'object'
    && typeof step.output.path === 'string' && (step.output.root !== undefined || step.capability === 'promote-file' || step.capability === 'write-file'));
  if (!deliver) return null;
  const row = el('div', 'deliver');
  const isStaging = deliver.capability === 'write-file' && deliver.output.root === undefined;
  const label = deliver.output.root === 'workshop' ? '交付到工作区' : isStaging ? '暂存文件（还没交付）' : '交付文件';
  row.append(el('span', 'k', label));
  const value = el('span', 'v', deliver.output.path);
  value.title = deliver.output.path;
  row.append(value, el('span', '', fmtBytes(deliver.output.bytes)));
  const copy = el('button', 'btn sm', '复制路径');
  copy.onclick = () => copyText(deliver.output.path, '路径已复制');
  row.append(copy);
  return row;
}

function failureBox(summary) {
  const failure = summary.failure;
  if (!failure) return null;
  const box = el('div', 'errbox');
  box.append(el('div', 'head', `${failure.step}${failure.capability ? ` · ${failure.capability}` : ''} · ${failure.code}`));
  if (failure.message) box.append(el('div', 'msg', failure.message));
  if (failure.hint) box.append(el('div', 'hint', failure.hint));
  if (failure.input) {
    const details = el('details');
    details.append(el('summary', 'hint', '这一步解析后的输入'), el('div', 'cmd', JSON.stringify(failure.input, null, 2)));
    box.append(details);
  }
  const acts = el('div', 'acts');
  if (failure.resume) {
    const again = el('button', 'btn sm primary', '按回执续跑');
    again.onclick = async () => {
      again.disabled = true;
      try {
        const out = await postJson(`/api/w/${encodeURIComponent(wsId)}/resume`, { runId: summary.runId });
        toast(`已续跑：${out.runId}`);
        runCache.delete(out.runId);
        refresh({ forceScroll: true });
      } catch (error) {
        again.disabled = false;
        toast(`续跑失败：${error.message}`);
      }
    };
    acts.append(again);
    const copy = el('button', 'btn sm', '复制续跑命令');
    copy.onclick = () => copyText(failure.resume, '续跑命令已复制');
    acts.append(copy);
    box.append(acts);
    box.append(el('div', 'cmd', failure.resume));
  }
  return box;
}

function runTurn(run, summary, input) {
  const wrap = el('article', 'turn');
  wrap.dataset.run = run.runId;
  const steps = summary?.steps ?? run.steps ?? [];
  const status = summary?.status ?? run.status;

  wrap.append(inputBubble(input, run.runId));

  if (steps.length) {
    const box = el('div', 'steps');
    steps.forEach((step, index) => box.append(stepRow(step, index + 1)));
    wrap.append(box);
  }

  if (status === 'running' || status === 'pending') {
    const { step, index, total } = currentStepOf(summary);
    const live = el('div', 'run-live');
    live.append(el('span', 'dot run'));
    live.append(el('span', 'txt', step ? `正在跑第 ${index}/${total} 步：${step.id}（${step.capability}）` : `正在跑（${total} 步）…`));
    wrap.append(live);
  } else if (summary?.failure) {
    const box = failureBox(summary);
    if (box) wrap.append(box);
  } else if (status === 'succeeded') {
    const result = resultBlock(run, steps);
    if (result) wrap.append(result);
  } else if (status === 'cancelled') {
    wrap.append(el('div', 'run-live', '这次运行被取消；已经跑完的步骤留在上面。'));
  }

  const deliver = status === 'succeeded' ? deliverRow(steps) : null;
  if (deliver) wrap.append(deliver);

  const meta = el('div', 'a-meta');
  meta.append(el('span', '', fmtTime(summary?.startedAt ?? run.startedAt)));
  meta.append(el('span', 'sp', '·'));
  meta.append(el('span', '', `${steps.length} 步`));
  const started = Date.parse(summary?.startedAt ?? run.startedAt ?? '');
  const ended = Date.parse(summary?.endedAt ?? run.endedAt ?? '');
  if (Number.isFinite(started) && Number.isFinite(ended)) {
    meta.append(el('span', 'sp', '·'), el('span', '', fmtMs(ended - started)));
  }
  const tokens = fmtTokens(summary?.usage);
  if (tokens) meta.append(el('span', 'sp', '·'), el('span', '', tokens));
  meta.append(el('span', 'sp', '·'), el('span', `status-${status}`, statusText(status)));
  meta.append(el('span', 'grow'));
  const inputKeys = input && typeof input === 'object' ? Object.keys(input).length : 0;
  if (inputKeys > 0) {
    const reuse = el('button', 'copy-btn', '沿用这次输入');
    reuse.title = '把这次运行的输入填进下面的输入区（不会直接跑）';
    reuse.onclick = () => {
      fillDraftFromInput(input);
      toast('已把这次的输入填回输入区');
    };
    meta.append(reuse);
  }
  const copyId = el('button', 'copy-btn', run.runId);
  copyId.title = '复制 runId';
  copyId.onclick = () => copyText(run.runId, 'runId 已复制');
  meta.append(copyId);
  wrap.append(meta);

  return wrap;
}

function emptyTranscript(message, big) {
  const box = el('div', 'empty-note');
  if (big) box.append(el('span', 'big', big));
  box.append(document.createTextNode(message));
  return box;
}

async function loadSummary(runId, knownStatus) {
  const cached = runCache.get(runId);
  const live = knownStatus === 'running' || knownStatus === 'pending';
  if (cached && !live) return cached;
  try {
    const data = await api(`/api/w/${encodeURIComponent(wsId)}/run/${encodeURIComponent(runId)}?verbose=1`);
    runCache.set(runId, data.summary ?? null);
    return data.summary ?? null;
  } catch {
    return cached ?? null;
  }
}

async function paintTranscript() {
  const box = $('transcript');
  if (!box) return;
  const scroll = $('scroll');
  const prevTop = scroll?.scrollTop ?? 0;
  const nearBottom = scroll ? scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 140 : true;
  const prevLast = transcriptRuns[transcriptRuns.length - 1]?.runId ?? '';
  box.innerHTML = '';
  if (!overview) return;

  if (!programDetail) {
    box.append(emptyTranscript('这个工作区还没有工作流。在工作区目录里建 programs/<工作流 id>/（manifest.json + program.json）就会出现在左边。', '还没有工作流'));
    transcriptRuns = [];
    return;
  }

  const recent = (overview.runs ?? [])
    .filter((run) => run.programId === progId)
    .slice(0, 8)
    .reverse();   // 接口给的是最新在前；对话式排法要最旧在上、最新在下
  let runs = recent;
  // 从「最近运行」点进来的那次可能比最近 8 次更早：把它并进来，按开始时间排好，别只是沉默地丢掉
  if (pinnedRun && !recent.some((run) => run.runId === pinnedRun)) {
    const extra = (overview.runs ?? []).find((run) => run.runId === pinnedRun);
    if (extra && extra.programId === progId) {
      runs = [...recent, extra].sort((a, b) => String(a.startedAt ?? '').localeCompare(String(b.startedAt ?? '')));
    }
  }
  transcriptRuns = runs;

  if (!runs.length) {
    const count = programDetail.inputs?.length ?? 0;
    const message = count
      ? '在下面的输入区填好，点右边的圆键就跑一次；跑完记录会按时间排在下面。'
      : '这条工作流不用输入，点右边的圆键就能跑一次；跑完记录会按时间排在下面。';
    box.append(emptyTranscript(message, `「${progId}」还没有跑过`));
    return;
  }

  for (const run of runs) {
    const summary = await loadSummary(run.runId, run.status);
    const input = run.input ?? null;
    box.append(runTurn(run, summary, input));
  }

  if (pinnedRun) {
    const node = [...box.querySelectorAll('.turn')].find((item) => item.dataset.run === pinnedRun);
    if (node) {
      node.classList.add('focus');
      if (scrollToRun) {
        node.scrollIntoView({ block: 'center' });
        scrollToRun = false;
        // 高亮淡下去，但这一条继续留在列表里，别下一次自动刷新就消失
        setTimeout(() => node.classList.remove('focus'), 2600);
      }
      return;
    }
  }
  const newRun = prevLast !== '' && (transcriptRuns[transcriptRuns.length - 1]?.runId ?? '') !== prevLast;
  if (newRun || prevLast === '' || nearBottom) scrollToBottom(true);
  else if (scroll) scroll.scrollTop = prevTop;
}

/* ---------------- 输入区 ---------------- */

function draftOf() {
  let draft = drafts.get(progId);
  if (!draft) {
    draft = { mode: 'form', values: {}, json: '' };
    drafts.set(progId, draft);
  }
  return draft;
}

function defaultMode(detail) {
  if (detail?.degraded) return 'json';
  const inputs = detail?.inputs ?? [];
  if (!inputs.length) return 'form';
  // 数组字段可以用「一行一条」的文本框表达（验收清单就是这么写的），
  // 真正表达不了的只有嵌套引用与对象字段。
  return inputs.some((item) => item.nested || item.type === 'object') ? 'json' : 'form';
}

/** 把一份输入填进输入区（不自动跑）。上次运行的输入与某一次运行的输入都走这里。 */
function labelOfInput(value, type) {
  if (typeof value === 'string') return value;
  if (type === 'array' && Array.isArray(value)) return value.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n');
  return JSON.stringify(value);
}

function fillDraftFromInput(input) {
  if (!programDetail) return;
  const draft = draftOf();
  draft.values = {};
  const typeOf = new Map((programDetail.inputs ?? []).map((item) => [item.key, item.type]));
  for (const [key, value] of Object.entries(input ?? {})) {
    draft.values[key] = labelOfInput(value, typeOf.get(key));
  }
  draft.json = JSON.stringify(input ?? {}, null, 2);
  draft.expanded = true;
  renderComposer({ forceInputs: true });
}

function fillFromLast() {
  const detail = programDetail;
  if (!detail) return;
  fillDraftFromInput(detail.lastInput ?? {});
  toast('已按上次运行填入');
}

function clearDraft() {
  const draft = draftOf();
  draft.values = {};
  draft.json = '';
  renderComposer({ forceInputs: true });
}

function setMode(mode) {
  const draft = draftOf();
  if (mode === draft.mode) return;
  if (mode === 'json') {
    draft.json = JSON.stringify(buildFormInput({ quiet: true }) ?? {}, null, 2);
  } else {
    try {
      const parsed = JSON.parse(draft.json || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const typeOf = new Map((programDetail?.inputs ?? []).map((item) => [item.key, item.type]));
        const flat = {};
        for (const [key, value] of Object.entries(parsed)) flat[key] = labelOfInput(value, typeOf.get(key));
        draft.values = flat;
      }
    } catch {
      toast('JSON 还没写对，先留在 JSON 模式');
      return;
    }
  }
  draft.mode = mode;
  renderComposer({ forceInputs: true });
}

/** 必填但还空着的字段（只在表单模式且合同能判准必填时才有内容）。 */
function missingRequired() {
  const inputs = programDetail?.inputs ?? [];
  const draft = programDetail ? draftOf() : null;
  if (!draft || draft.mode !== 'form') return [];
  return inputs
    .filter((item) => item.required)
    .filter((item) => String(draft.values[item.key] ?? '').trim() === '')
    .map((item) => item.key);
}

function buildFormInput({ quiet } = {}) {
  const detail = programDetail;
  if (!detail) return {};
  const draft = draftOf();
  const out = {};
  for (const field of detail.inputs ?? []) {
    const raw = draft.values[field.key];
    if (raw === undefined || raw === null || String(raw).trim() === '') continue;
    if (field.type === 'number') {
      const value = Number(String(raw).trim());
      if (!Number.isFinite(value)) {
        if (!quiet) toast(`「${field.key}」要填数字`);
        if (!quiet) throw new Error(`${field.key}: 要填数字`);
        continue;
      }
      out[field.key] = value;
    } else if (field.type === 'array') {
      const text = String(raw);
      const trimmed = text.trim();
      // 整段 JSON 数组也收（从别处拷过来时省得手工改成一行一条）
      if (trimmed.startsWith('[')) {
        let parsed = null;
        try {
          parsed = JSON.parse(trimmed);
        } catch (error) {
          if (!quiet) {
            toast(`「${field.key}」看起来像 JSON 数组但解析不了：${error.message}`);
            throw error;
          }
        }
        if (Array.isArray(parsed)) {
          out[field.key] = parsed;
          continue;
        }
        if (parsed !== null && !quiet) {
          toast(`「${field.key}」要数组`);
          throw new Error(`${field.key}: 要数组`);
        }
      }
      out[field.key] = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    } else if (field.type === 'boolean') {
      const text = String(raw).trim().toLowerCase();
      if (text === 'true' || text === '是') out[field.key] = true;
      else if (text === 'false' || text === '否') out[field.key] = false;
      else {
        if (!quiet) toast(`「${field.key}」填 true 或 false`);
        if (!quiet) throw new Error(`${field.key}: 要填 true/false`);
      }
    } else {
      out[field.key] = raw;
    }
  }
  return out;
}

let inputSig = '';
function renderInputs(force = false) {
  const fields = $('inputFields');
  const headBox = $('inputHead');
  if (!fields || !headBox) return;
  const detail = programDetail;
  const draft = detail ? draftOf() : null;
  // 刷新是每几百毫秒一次的：同一工作流、同一模式就别重建输入区，否则正在打字的
  // 输入框会被换掉，光标和内容都没了。
  const sig = `${wsId}|${progId}|${draft?.mode ?? '-'}|${(detail?.inputs ?? []).map((item) => `${item.key}:${item.type}`).join(',')}|${detail?.source ?? ''}`;
  if (!force && sig === inputSig && fields.childElementCount) return;
  inputSig = sig;
  fields.innerHTML = '';
  headBox.innerHTML = '';
  if (!detail) {
    fields.append(el('div', 'field-note', '左边选一条工作流，这里会出现它的输入。'));
    return;
  }

  const pid = el('span', 'pid', detail.id);
  headBox.append(pid);
  if (detail.degraded) {
    const warn = el('span', 'need', '读不到工作流的输入清单：面板进程是旧版，关窗再双击一次快捷方式就好（现在只能整段写 JSON）');
    headBox.append(warn);
    const area = el('textarea', 'json-editor');
    area.value = draft.json;
    area.placeholder = '{"from": "C:/central/x.txt", "to": "out.txt"}';
    area.spellcheck = false;
    area.oninput = () => { draft.json = area.value; };
    area.onkeydown = (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submitRun(); }
    };
    fields.append(area);
    const note = el('div', 'field-note', Object.keys(detail.lastInput ?? {}).length
      ? `上次输入：${short(JSON.stringify(detail.lastInput), 120)}`
      : '这条工作流还没有跑过');
    fields.append(note);
    return;
  }
  const need = el('span', 'need');
  const inputs = detail.inputs ?? [];
  const filled = inputs.filter((item) => {
    const value = draft.values[item.key];
    return value !== undefined && String(value).trim() !== '';
  }).length;
  if (!inputs.length) need.textContent = '这条工作流不需要输入';
  else if (draft.mode === 'json') need.textContent = `需要 ${inputs.length} 个输入 · JSON`;
  else need.textContent = `需要 ${inputs.length} 个输入${filled ? ` · 已填 ${filled}` : ''}`;
  if (detail.source === 'archived') need.textContent += ' · 按存档运行';
  headBox.append(need);

  if (inputs.length && !inputs.some((item) => item.nested || item.type === 'object')) {
    const toggle = el('button', 'pill', draft.mode === 'json' ? '用表单' : '写 JSON');
    toggle.title = draft.mode === 'json' ? '换成一行一个字段的表单' : '换成写整段 JSON（字段多、要粘贴长文时更顺手）';
    toggle.onclick = () => setMode(draft.mode === 'json' ? 'form' : 'json');
    headBox.append(toggle);
  } else if (inputs.length) {
    const badge = el('span', 'pill on', 'JSON');
    badge.title = '这条工作流的输入有嵌套字段（例如 $input.limit.total），只能用 JSON 写';
    headBox.append(badge);
  }

  if (!inputs.length) {
    fields.append(el('div', 'field-note', `这条工作流直接跑就行：${detail.steps.map((step) => step.id).join(' → ')}`));
    return;
  }

  if (draft.mode === 'json') {
    const area = el('textarea', 'json-editor');
    area.value = draft.json;
    area.placeholder = JSON.stringify(Object.fromEntries(inputs.map((item) => [item.key, item.type === 'number' ? 0 : ''])), null, 2);
    area.spellcheck = false;
    area.oninput = () => { draft.json = area.value; };
    area.onkeydown = (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submitRun(); }
    };
    fields.append(area);
    if (Object.keys(detail.lastInput ?? {}).length) {
      const note = el('div', 'field-note', `上次输入：${short(JSON.stringify(detail.lastInput), 120)}`);
      fields.append(note);
    }
    return;
  }

  const collapsed = inputs.length > 4 && draft.expanded !== true;
  const visible = collapsed ? inputs.slice(0, 3) : inputs;
  for (const field of visible) {
    const row = el('div', 'field-row');
    row.dataset.key = field.key;
    const key = el('div', 'field-key');
    key.append(document.createTextNode(field.key));
    if (field.required) {
      const mark = el('span', 'req', '*');
      mark.title = '必填（能力合同里 required）';
      key.append(mark);
    }
    if (field.type === 'number') key.append(el('span', 'ty', ' 数字'));
    if (field.type === 'array') key.append(el('span', 'ty', ' 一行一条'));
    if (field.description) row.title = field.description;
    row.append(key);
    const last = detail.lastInput?.[field.key];
    const described = field.description ? `例：${short(field.description, 42)}` : '';
    const lastText = Array.isArray(last)
      ? `${last.slice(0, 3).map((item) => String(item)).join('、')}${last.length > 3 ? '…' : ''}`
      : short(last, 50);
    const hint = last === undefined ? described : `上次：${lastText}`;

    if (field.type === 'number' || field.type === 'boolean') {
      const input = el('input');
      input.type = 'text';
      input.inputMode = field.type === 'number' ? 'decimal' : 'text';
      input.value = draft.values[field.key] ?? '';
      input.placeholder = hint || (field.type === 'number' ? '填数字，例如 6' : 'true 或 false');
      input.oninput = () => { draft.values[field.key] = input.value; };
      input.onkeydown = (event) => {
        if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submitRun(); }
      };
      row.append(input);
    } else {
      const area = el('textarea');
      area.rows = field.type === 'array' ? 3 : 1;
      area.value = draft.values[field.key] ?? '';
      area.placeholder = hint || (field.type === 'array' ? '一行一条，例如：\n首句给出结论\n数据要标单位' : '填文本');
      area.spellcheck = false;
      const grow = () => {
        area.style.height = 'auto';
        area.style.height = `${Math.min(area.scrollHeight, 200)}px`;
      };
      area.oninput = () => { draft.values[field.key] = area.value; grow(); };
      area.onkeydown = (event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submitRun(); }
      };
      row.append(area);
      requestAnimationFrame(grow);
    }
    fields.append(row);
  }

  if (inputs.length > 4) {
    const more = el('div', 'field-note');
    const toggle = el('button', 'pill', collapsed ? `展开全部 ${inputs.length} 个字段` : '收起');
    toggle.onclick = () => {
      draft.expanded = collapsed;
      renderComposer({ forceInputs: true });
    };
    more.append(toggle);
    fields.append(more);
  }
}

function iconArrow() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M8 13V3M3.5 7.5 8 3l4.5 4.5');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.8');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

function iconStop() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  rect.setAttribute('x', '3.5');
  rect.setAttribute('y', '3.5');
  rect.setAttribute('width', '9');
  rect.setAttribute('height', '9');
  rect.setAttribute('rx', '1.6');
  rect.setAttribute('fill', 'currentColor');
  svg.append(rect);
  return svg;
}

function renderComposer({ forceInputs = false } = {}) {
  renderInputs(forceInputs);
  const left = $('cbarLeft');
  const right = $('cbarRight');
  if (!left || !right) return;
  left.innerHTML = '';
  right.innerHTML = '';

  const running = progId ? runningRunOf(progId) : null;
  if (!running && programDetail) {
    const inputs = programDetail.inputs ?? [];
    const hasLast = Object.keys(programDetail.lastInput ?? {}).length > 0;
    if (inputs.length || programDetail.degraded) {
      const fill = el('button', 'pill', '沿用上次输入');
      fill.disabled = !hasLast;
      fill.title = hasLast ? '把上次运行的输入填进来' : '这条工作流还没有跑过';
      fill.onclick = () => fillFromLast();
      const clear = el('button', 'pill', '清空');
      clear.onclick = () => clearDraft();
      left.append(fill, clear);
    }
    if (programDetail.previewError) {
      const bad = el('span', 'hint bad', `预检不过：${programDetail.previewError}`);
      bad.title = programDetail.previewError;
      left.append(bad);
    } else {
      const hint = el('span', 'hint', programDetail.source === 'archived'
        ? '只在运行存档里：按当时的步骤重跑'
        : inputs.length ? 'Ctrl+Enter 运行' : '点右边圆键运行');
      left.append(hint);
    }
  } else if (running) {
    left.append(el('span', 'hint', `这条工作流正在跑（${running.runId}）`));
  }

  if (running) {
    const stop = el('button', 'send');
    stop.id = 'stopBtn';
    stop.title = '停止这次运行（已跑完的步骤会保留）';
    stop.setAttribute('aria-label', '停止');
    stop.append(iconStop());
    stop.onclick = () => cancelRun(running.runId);
    right.append(stop);
  } else {
    const send = el('button', 'send');
    send.id = 'runBtn';
    send.title = '运行这条工作流';
    send.setAttribute('aria-label', '运行');
    send.append(iconArrow());
    send.disabled = !wsId || !progId || Boolean(programDetail?.previewError);
    send.onclick = () => submitRun();
    right.append(send);
  }
}

/**
 * 输入卡下面那行：只留「这道工作流有多大代价」的三个关键数（步数 / 模型调用 / 写盘），
 * 外加真正需要注意的警告（未验收就交付、工作流有问题）。
 * 输入字段数、产物字段、运行次数、最近状态、存档来源都收进 title——要查的时候悬停就有，
 * 不该和输入框抢视线。
 */
function renderUsage() {
  const node = $('cusage');
  if (!node) return;
  if (!programDetail) {
    node.textContent = '选一条工作流后，这里会写它的规模与最近一次运行';
    node.title = '';
    node.classList.remove('on', 'bad');
    return;
  }
  const runs = (overview?.runs ?? []).filter((run) => run.programId === progId);
  const last = runs[0] ?? null;
  const inputCount = programDetail.inputs?.length ?? 0;
  const preview = programDetail.preview;

  const bits = [`${programDetail.steps.length} 步`];
  if (preview) {
    // 模型调用要花钱：先说清大概几次；map 的元素数运行前不知道，就标「至少」
    bits.push(preview.modelCalls ? `模型 ${preview.modelCalls}${preview.modelCallsAtLeast ? '+' : ''} 次` : '不调模型');
    if (preview.writes) bits.push(`写盘 ${preview.writes} 步`);
  }
  if ((preview?.commits ?? []).length) bits.push(`交付 ${preview.commits.length} 步`);
  if ((preview?.warnings ?? []).some((item) => item.code === 'COMMIT_BEFORE_VERIFY')) bits.push('未验收就交付');
  if (programDetail.previewError) bits.push('工作流有问题，先修');
  node.textContent = bits.join(' · ');

  const detail = [
    `工作流 ${programDetail.id}`,
    `${programDetail.steps.length} 步 · ${inputCount ? `${inputCount} 个输入` : '不用输入'}`,
  ];
  if ((preview?.outputFields ?? []).length) detail.push(`产物字段：${preview.outputFields.join('、')}`);
  detail.push(`${programDetail.runs ?? runs.length} 次运行${last ? ` · 最近${statusText(last.status)} ${fmtTime(last.startedAt)}` : ''}`);
  if (programDetail.source === 'archived') detail.push('只在运行存档里：按当时的步骤重跑');
  if (programDetail.previewError) detail.push(`预检不过：${programDetail.previewError}`);
  detail.push(overview?.workshop?.path ?? '');
  node.title = detail.filter(Boolean).join(String.fromCharCode(10));

  node.classList.toggle('on', Boolean(inputCount));
  node.classList.toggle('bad', Boolean(programDetail.previewError));
}

/* ---------------- 运行与停止 ---------------- */

function currentInput() {
  const draft = programDetail ? draftOf() : null;
  if (!programDetail) throw new Error('先选一条工作流');
  if (!(programDetail.inputs ?? []).length) return {};
  if (draft.mode === 'json') {
    const raw = (draft.json ?? '').trim();
    if (raw === '') return {};
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`输入不是合法 JSON：${error.message}`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('输入要是一个 JSON 对象');
    return parsed;
  }
  return buildFormInput();
}

async function submitRun() {
  if (!wsId || !progId) return toast('先选工作区与工作流');
  const missing = missingRequired();
  if (missing.length) {
    const draft = draftOf();
    draft.expanded = true;
    renderComposer({ forceInputs: true });
    toast(`还差必填：${missing.join('、')}`);
    requestAnimationFrame(() => {
      const row = document.querySelector(`.field-row[data-key="${missing[0]}"]`);
      const target = row?.querySelector('input, textarea');
      target?.focus();
    });
    return;
  }
  const acceptanceWarning = (programDetail?.preview?.warnings ?? []).find((item) => item.code === 'COMMIT_BEFORE_VERIFY');
  if (acceptanceWarning && !confirm(`${acceptanceWarning.message}。\n\n仍然运行？（建议先接上 acceptance 模板里的 verify 步骤）`)) return;
  let input;
  try {
    input = currentInput();
  } catch (error) {
    toast(error.message);
    return;
  }
  const send = $('runBtn');
  if (send) send.disabled = true;
  try {
    const out = await postJson(`/api/w/${encodeURIComponent(wsId)}/run`, { program: progId, input });
    toast(`已启动 ${out.runId}`);
    runCache.delete(out.runId);
    await refresh({ forceScroll: true });
  } catch (error) {
    toast(`运行失败：${error.message}`);
  } finally {
    if (send) send.disabled = false;
  }
}

async function runEmpty(programId) {
  if (!wsId) return;
  try {
    const out = await postJson(`/api/w/${encodeURIComponent(wsId)}/run`, { program: programId, input: {} });
    toast(`已启动 ${out.runId}`);
    runCache.delete(out.runId);
    await refresh({ forceScroll: programId === progId });
  } catch (error) {
    toast(`运行失败：${error.message}`);
  }
}

/**
 * 停止一次运行：后端已经区分「已确认停下 / 请求已发出但还在收尾 / 本来就已经结束」，
 * 前端不能一律说「已请求停止」——那会让人以为任务已经停了。
 * 也不提前把运行状态改成 cancelled：卡片只按后端返回的真实状态画。
 */
async function cancelRun(runId) {
  try {
    const out = await postJson(`/api/w/${encodeURIComponent(wsId)}/cancel`, { runId });
    runCache.delete(runId);
    if (out?.cancelled === true) toast('已停止');
    else if (out?.cancelRequested === true) toast('已请求停止，正在收尾');
    else toast(`这条运行已经结束（${statusText(out?.status)}）`);
    await refresh();
  } catch (error) {
    toast(`停止失败：${error.message}`);
  }
}

/* ---------------- 刷新 ---------------- */

async function loadProgramDetail(programId) {
  try {
    return await api(`/api/w/${encodeURIComponent(wsId)}/program/${encodeURIComponent(programId)}`);
  } catch (error) {
    // 服务端还没有这个接口（面板进程是旧版，改了代码但没重开）：退回整段 JSON 输入，
    // 并在输入区把原因写清楚，别让整页变成「加载失败」。
    const entry = (overview?.programs ?? []).find((program) => program.id === programId) ?? null;
    const lastRun = (overview?.runs ?? []).find((run) => run.programId === programId) ?? null;
    return {
      id: programId,
      title: entry?.title ?? '',
      source: entry?.source ?? 'installed',
      steps: [],
      inputs: [],
      lastInput: lastRun?.input ?? {},
      runs: (overview?.runs ?? []).filter((run) => run.programId === programId).length,
      degraded: String(error?.message ?? error),
    };
  }
}

function pickProgram(routeProgram) {
  const programs = overview?.programs ?? [];
  if (!programs.length) return '';
  if (programs.some((program) => program.id === routeProgram)) return routeProgram;
  const ordered = [...programs].filter((program) => program.last)
    .sort((a, b) => String(b.last?.startedAt ?? '').localeCompare(String(a.last?.startedAt ?? '')));
  return ordered[0]?.id ?? programs[0].id;
}

async function refresh({ forceScroll = false, hard = false, announce = false } = {}) {
  if (painting) return;
  painting = true;
  try {
    const route = parseRoute();
    if (!route.ws) {
      const boot = await api(`/api/console${hard ? '?recover=1&rescan=1' : ''}`);
      workshops = boot.workshops ?? [];
      scanInfo = boot.scan ?? scanInfo;
      if (announce && boot.scan) {
        const added = boot.scan.added ?? [];
        const removed = boot.scan.removed ?? [];
        const bits = [`已重扫：${boot.scan.total ?? workshops.length} 个工作区`];
        if (added.length) bits.push(`新增 ${added.slice(0, 3).map((item) => item.name ?? item.id).join('、')}${added.length > 3 ? ` 等 ${added.length} 个` : ''}`);
        if (removed.length) bits.push(`少了 ${removed.length} 个`);
        if (!added.length && !removed.length) bits.push('没有变化');
        toast(bits.join(' · '));
      }
      consoleData = { recent: boot.recent ?? [], today: boot.today ?? { runs: 0, failed: 0, running: 0 } };
      wsId = '';
      progId = '';
      overview = null;
      programDetail = null;
      showPage(false);
      document.title = '工作区控制台 · agent-toolkit';
      renderStats();
      renderCards();
      renderFeed();
      renderRuntime();
      if (forceScroll) window.scrollTo(0, 0);
      return;
    }

    wsId = route.ws;
    overview = await api(`/api/w/${encodeURIComponent(wsId)}/overview${hard ? '?refresh=1' : ''}`);
    progId = pickProgram(route.program);
    if (route.run && route.run !== pinnedRun) {
      const target = (overview.runs ?? []).find((run) => run.runId === route.run);
      if (target && target.programId === progId) {
        pinnedRun = route.run;
        scrollToRun = true;
        // 地址里的 ?run= 清掉：后面自动刷新不要反复定位
        const url = new URL(location.href);
        url.searchParams.delete('run');
        history.replaceState(null, '', `${url.pathname}${url.search}`);
      }
    }
    if (pinnedRun) {
      const pinned = (overview.runs ?? []).find((run) => run.runId === pinnedRun);
      if (!pinned || pinned.programId !== progId) pinnedRun = '';
    }
    programDetail = progId ? await loadProgramDetail(progId, route.program) : null;
    if (progId && !drafts.has(progId)) {
      drafts.set(progId, { mode: defaultMode(programDetail), values: {}, json: '' });
    }
    const draft = progId ? draftOf() : null;
    if (draft && programDetail) {
      const inputs = programDetail.inputs ?? [];
      // 只有嵌套引用与对象字段必须写 JSON；数组字段用「一行一条」的文本框就行
      if (draft.mode === 'form' && inputs.some((item) => item.nested || item.type === 'object')) {
        draft.mode = 'json';
      }
    }

    // 只保留还在列表里的运行的缓存，别让它无限长
    const keep = new Set((overview.runs ?? []).map((run) => run.runId));
    for (const runId of [...runCache.keys()]) if (!keep.has(runId)) runCache.delete(runId);

    showPage(true);
    document.title = `${overview.workshop?.name ?? wsId} · ${progId || '工作流'} · agent-toolkit`;
    renderSide();
    renderHead();
    renderLive();
    renderComposer();
    renderUsage();
    await paintTranscript();
    if (forceScroll) scrollToBottom(true);
  } catch (error) {
    // 控制台刷新失败（例如 workshops.json 里 id 写重了）：保留现有列表，只把原因说出来，
    // 不要把整页换成「加载失败」——面板本身还在正常跑。
    if (!$('consolePage')?.hidden) {
      toast(`刷新失败：${error.message}`);
    } else {
      const transcript = $('transcript');
      if (transcript) transcript.innerHTML = `<div class="errbox">加载失败：${esc(error.message)}</div>`;
    }
  } finally {
    painting = false;
  }
}

function scheduleRefresh(delay = 350) {
  if (timer) return;
  timer = setTimeout(() => { timer = null; refresh(); }, delay);
}

/* ---------------- 滚动 ---------------- */

function scrollToBottom(force) {
  const scroll = $('scroll');
  if (!scroll) return;
  const near = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 140;
  if (force || near) scroll.scrollTop = scroll.scrollHeight;
}

function watchScroll() {
  const scroll = $('scroll');
  if (!scroll) return;
  scroll.addEventListener('scroll', () => {
    const near = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 140;
    $('tobottom')?.classList.toggle('on', !near);
  });
  const bottom = $('tobottom');
  if (bottom) bottom.onclick = () => scrollToBottom(true);
}

/* ---------------- 侧栏宽度与抽屉 ---------------- */

function initResizer() {
  const handle = $('handle');
  const frame = $('framePage');
  if (!handle || !frame) return;
  const KEY = 'agent-toolkit.side-w';
  const MIN = 208;
  const MAX = 420;
  const DEFAULT = 280;
  const apply = (width) => {
    const clamped = Math.max(MIN, Math.min(MAX, Math.round(width)));
    document.documentElement.style.setProperty('--side-w', `${clamped}px`);
    return clamped;
  };
  const saved = Number(localStorage.getItem(KEY));
  if (Number.isFinite(saved) && saved >= MIN && saved <= MAX) apply(saved);

  let drag = null;
  let chip = null;
  const start = (event) => {
    if (event.button !== 0 || drag) return;
    event.preventDefault();
    drag = { id: event.pointerId, startX: event.clientX, base: parseFloat(getComputedStyle(frame).getPropertyValue('--side-w')) || DEFAULT };
    frame.classList.add('dragging');
    chip = el('div', 'wchip');
    chip.style.left = `${event.clientX}px`;
    chip.style.top = `${event.clientY - 24}px`;
    chip.textContent = `${Math.round(drag.base)}px`;
    document.body.append(chip);
  };
  const move = (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const width = apply(drag.base + (event.clientX - drag.startX));
    if (chip) {
      chip.style.left = `${event.clientX}px`;
      chip.style.top = `${event.clientY - 24}px`;
      chip.textContent = `${width}px`;
    }
  };
  const end = () => {
    if (!drag) return;
    drag = null;
    frame.classList.remove('dragging');
    chip?.remove();
    chip = null;
    const width = parseFloat(getComputedStyle(frame).getPropertyValue('--side-w')) || DEFAULT;
    localStorage.setItem(KEY, String(Math.round(width)));
  };
  handle.addEventListener('pointerdown', start);
  document.addEventListener('pointermove', move, { passive: true });
  document.addEventListener('pointerup', end);
  document.addEventListener('pointercancel', end);
  handle.addEventListener('dblclick', () => {
    apply(DEFAULT);
    localStorage.setItem(KEY, String(DEFAULT));
    toast('侧栏宽度复位');
  });
  handle.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const width = apply((parseFloat(getComputedStyle(frame).getPropertyValue('--side-w')) || DEFAULT) + (event.key === 'ArrowRight' ? 16 : -16));
    localStorage.setItem(KEY, String(width));
  });
  const narrow = () => frame.classList.toggle('narrow', window.innerWidth <= 768);
  narrow();
  window.addEventListener('resize', narrow);
}

function toggleDrawer(open) {
  const side = $('side');
  const scrim = $('scrim');
  if (!side || !scrim) return;
  const next = open === undefined ? !side.classList.contains('drawer') : open;
  side.classList.toggle('drawer', next);
  scrim.classList.toggle('hidden', !next);
}

function closeDrawer() {
  toggleDrawer(false);
}

/* ---------------- 快捷键 ---------------- */

function wireKeys() {
  const scrim = $('scrim');
  if (scrim) scrim.onclick = () => closeDrawer();
  document.addEventListener('keydown', (event) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName ?? '');
    if (event.key === 'Escape') {
      if (!$('scrim')?.classList.contains('hidden')) { closeDrawer(); return; }
      const search = $('search');
      if (search && document.activeElement === search) { search.value = ''; renderSearchHits(''); search.blur(); }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && (event.key === 'k' || event.key === 'K')) {
      const search = $('search');
      if (search && !$('consolePage')?.hidden) {
        event.preventDefault();
        search.focus();
        search.select();
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      if (!wsId || !progId) return;
      event.preventDefault();
      submitRun();
      return;
    }
    // 输入区之外按斜杠键聚焦搜索；输入区之内不抢键
    if (event.key === '/' && !typing && !$('consolePage')?.hidden) {
      const search = $('search');
      if (search) { event.preventDefault(); search.focus(); }
    }
  });
  window.addEventListener('popstate', () => refresh());
}

/* ---------------- SSE ---------------- */

function connectLive() {
  const source = new EventSource('/api/events');
  source.onopen = () => { liveOn = true; renderLive(); };
  source.onerror = () => { liveOn = false; renderLive(); };
  source.onmessage = (message) => {
    let data = null;
    try { data = JSON.parse(message.data); } catch { return; }
    if (!data) return;
    if (data.runId) runCache.delete(data.runId);
    if (wsId && data.ws && data.ws !== wsId) return;
    if (wsId && data.runId) {
      // 别的工作流在跑就别刷当前页：整页重绘一次不便宜，也没人看别处的进度
      const run = (overview?.runs ?? []).find((item) => item.runId === data.runId);
      if (run && run.programId && run.programId !== progId) return;
    }
    scheduleRefresh(data.type === 'run' ? 120 : 600);
  };
}

/* ---------------- 启动 ---------------- */

initResizer();
wireConsole();
wireKeys();
watchScroll();
refresh();
connectLive();
setInterval(paintElapsed, 1000);
