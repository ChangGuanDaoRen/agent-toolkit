// 唯一对外入口：注册内置能力、扫程序目录加载程序、把 runner 的动作转出去。
// 上层（CLI、将来的 MCP）只认这几个方法，不直接碰 registry / runner。
//
// 程序目录可以有多个：工具箱自带的全局Workflow库 + 工作区本地的 programs/。
// 同 id 时后加载的（工作区本地）覆盖先加载的（全局），这样工作区能改Workflow而不动全局库。
import { getEnv } from './env.mjs';
import { currentWorkspaceRoot } from './workspace.mjs';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadInstances } from './instances.mjs';
import { contractView } from './contract.mjs';
import {
  registerCapability,
  registerBuiltin,
  registerProgram,
  clearPrograms,
  getProgram,
  getCapability,
  getBuiltin,
  listCapabilities as registryListCapabilities,
  listBuiltins as registryListBuiltins,
  listLlmCapabilities as registryListLlmCapabilities,
  listPrograms as registryListPrograms,
  markStandard,
} from './registry.mjs';
import { contract as readFileContract } from '../capabilities/read-file.mjs';
import { contract as listDirContract } from '../capabilities/list-dir.mjs';
import { contract as appendFileContract } from '../capabilities/append-file.mjs';
import { contract as diffTextContract } from '../capabilities/diff-text.mjs';
import { contract as extractDocumentContract } from '../capabilities/extract-document.mjs';
import { contract as movePathContract } from '../capabilities/move-path.mjs';
import { contract as deletePathContract } from '../capabilities/delete-path.mjs';
import { contract as restorePathContract } from '../capabilities/restore-path.mjs';
import { getContract as jsonGetContract, setContract as jsonSetContract } from '../capabilities/json.mjs';
import { parseContract as csvParseContract, buildContract as csvBuildContract } from '../capabilities/csv.mjs';
import { contract as arrayTransformContract } from '../capabilities/array-transform.mjs';
import { contract as writeFileContract } from '../capabilities/write-file.mjs';
import { contract as decodeTextContract } from '../capabilities/decode-text.mjs';
import { contract as encodeTextContract } from '../capabilities/encode-text.mjs';
import { contract as promoteFileContract } from '../capabilities/promote-file.mjs';
import { contract as processRunContract } from '../capabilities/process-run.mjs';
import { contract as verifyDataContract } from '../capabilities/verify-data.mjs';
import { contract as extractContract } from '../capabilities/extract.mjs';
import { contract as draftContract } from '../capabilities/draft.mjs';
import { contract as judgeContract } from '../capabilities/judge.mjs';
import { contract as drawContract } from '../capabilities/draw.mjs';
import { contract as animateContract } from '../capabilities/animate.mjs';
import { contract as stripFenceContract } from '../capabilities/strip-fence.mjs';
import { contract as splitLinesContract } from '../capabilities/split-lines.mjs';
import { contract as fillTemplateContract } from '../capabilities/fill-template.mjs';
import { contract as mergeTextContract } from '../capabilities/merge-text.mjs';
import { contract as sliceTextContract } from '../capabilities/slice-text.mjs';
import { contract as replaceTextContract } from '../capabilities/replace-text.mjs';
import { contract as verifyNumberContract } from '../capabilities/verify-number.mjs';
import * as runner from './runner.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..', '..');
const GLOBAL_PROGRAMS_DIR = path.join(PROJECT_ROOT, 'programs');

// 能力（函数）：会调模型的那五个。Agent只能挑这些组成工作流。
// 判据：函数 = 内含一次模型调用；不调模型的不是能力，是执行器的动作。
// 统一 Capability Registry：不再有「函数 / 内置动作」两张表；
// 这里按 provider 类型注册：LLM Provider（模型驱动）与 Native Provider（本地确定性代码）。
registerCapability(extractContract.id, extractContract, { provider: 'llm' });
registerCapability(draftContract.id, draftContract, { provider: 'llm' });
registerCapability(drawContract.id, drawContract, { provider: 'llm' });
registerCapability(animateContract.id, animateContract, { provider: 'llm' });
registerCapability(judgeContract.id, judgeContract, { provider: 'llm' });

// 本地确定性能力（原「内置动作」，现与 LLM 能力同一张 Capability Registry，provider=native）：
// 读写、编解码、拼模板、切行、剥壳、结构校验。同样守边界、可被 Workflow 引用。
registerBuiltin(readFileContract.id, readFileContract);
registerBuiltin(listDirContract.id, listDirContract);
registerBuiltin(appendFileContract.id, appendFileContract);
registerBuiltin(diffTextContract.id, diffTextContract);
registerBuiltin(extractDocumentContract.id, extractDocumentContract);
registerBuiltin(movePathContract.id, movePathContract);
registerBuiltin(deletePathContract.id, deletePathContract);
registerBuiltin(restorePathContract.id, restorePathContract);
registerBuiltin(jsonGetContract.id, jsonGetContract);
registerBuiltin(jsonSetContract.id, jsonSetContract);
registerBuiltin(csvParseContract.id, csvParseContract);
registerBuiltin(csvBuildContract.id, csvBuildContract);
registerBuiltin(arrayTransformContract.id, arrayTransformContract);
registerBuiltin(writeFileContract.id, writeFileContract);
registerBuiltin(decodeTextContract.id, decodeTextContract);
registerBuiltin(encodeTextContract.id, encodeTextContract);
registerBuiltin(promoteFileContract.id, promoteFileContract);
registerBuiltin(processRunContract.id, processRunContract);
registerBuiltin(verifyDataContract.id, verifyDataContract);
registerBuiltin(stripFenceContract.id, stripFenceContract);
registerBuiltin(splitLinesContract.id, splitLinesContract);
registerBuiltin(fillTemplateContract.id, fillTemplateContract);
registerBuiltin(mergeTextContract.id, mergeTextContract);
registerBuiltin(sliceTextContract.id, sliceTextContract);
registerBuiltin(replaceTextContract.id, replaceTextContract);
registerBuiltin(verifyNumberContract.id, verifyNumberContract);

// 标准能力快照：独立 worker 只认这些 id（见 registry.isStandardCapability）。
// 测试进程里临时注册的能力不在快照里，那条程序就只能在本进程执行。
markStandard();

// 工作流根目录：全局在前，工作区本地在后（后加载的覆盖同 id）。
// 新约定 workflows/ 优先；旧 programs/ 继续扫（兼容旧工作区与旧测试）。
function programRoots() {
  const roots = [];
  const add = (dir) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    if (!roots.includes(resolved)) roots.push(resolved);
  };
  const globalWorkflows = path.join(PROJECT_ROOT, 'workflows');
  if (fsSync.existsSync(globalWorkflows)) add(globalWorkflows);
  add(GLOBAL_PROGRAMS_DIR);
  add(getEnv('PROGRAMS_DIR'));
  const ws = workspaceRoot();
  if (ws) {
    if (fsSync.existsSync(path.join(ws, 'workflows'))) add(path.join(ws, 'workflows'));
    if (fsSync.existsSync(path.join(ws, 'programs'))) add(path.join(ws, 'programs'));
  }
  return roots;
}

// 影子加载：扫每个根目录下的子目录，manifest.json + program.json 齐全才算一个程序
// onError：装错一个工作流不要拖死整张清单（面板一个进程要看多个工作区），把错误交给调用方报出来。
async function loadPrograms(onError) {
  // 实例表按数据根读一次就够；工作流里写 use 的步骤在这一层展开成 capability + input
  const instances = loadInstances();
  for (const root of programRoots()) {
    let entries = [];
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') continue; // 这个根还没有目录，不算错
      throw err;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(root, entry.name);
      let manifest;
      let program;
      try {
        manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));
        program = JSON.parse(await fs.readFile(path.join(dir, 'program.json'), 'utf8'));
      } catch (err) {
        if (err.code === 'ENOENT') continue; // 缺文件就不算程序，跳过
        if (onError) { onError(err, dir); continue; }
        throw err;
      }
      try {
        registerProgram(manifest.id ?? entry.name, manifest, program, instances);
      } catch (err) {
        if (!onError) throw err;
        onError(err, dir);
      }
    }
  }
}

// 启动时加载 Workflow：单个 Workflow 装不上（例如引用尚未连接的 mcp.* 能力）只记进错误表，
// 不拖垮整个 service 导入；Runtime 初始化连上 MCP 后会 reloadPrograms 再装一次。
let initialLoadErrors = [];
await loadPrograms((err, dir) => initialLoadErrors.push({ program: path.basename(dir), error: String(err?.message ?? err) }));

/**
 * 按当前环境变量重新装载工作流表（能力不动）。
 * 面板服务多个工作区，每处理一个工作区前调一次；装不成功的工作流只进 errors，不进表。
 * 返回 [{ program, error }]。
 */
export async function reloadPrograms() {
  const errors = [];
  clearPrograms();
  await loadPrograms((err, dir) => errors.push({ program: path.basename(dir), error: String(err?.message ?? err) }));
  initialLoadErrors = errors;
  return errors;
}

/** 最近一次 Workflow 加载的错误表（不可用的 Workflow 与原因）。 */
export function workflowLoadErrors() {
  return initialLoadErrors;
}

export const startRun = runner.startRun;
export const resumeRun = runner.resumeRun;
export const inspectRun = runner.inspectRun;
export const getResult = runner.getResult;
export const waitRun = runner.waitRun;
export const compareRuns = runner.compareRuns;

/** 工作区表现：最近 days 天的运行摘要里聚合能力、模型与按天数据。 */
export async function stats({ days = 7 } = {}) {
  const { collectRunStats } = await import('./stats.mjs');
  const asked = Number(days);
  const windowDays = Number.isFinite(asked) && asked >= 1 ? Math.min(365, Math.floor(asked)) : 7;
  const sinceMs = Date.now() - windowDays * 24 * 60 * 60 * 1000;
  const listed = await runner.listRuns(500);
  return { windowDays, ...collectRunStats({ runs: listed.runs ?? [], sinceMs }) };
}
export const validateProgram = runner.validateProgram;

export async function acceptanceTemplates() {
  const { listAcceptanceTemplates } = await import('./acceptance.mjs');
  return listAcceptanceTemplates();
}

export async function buildAcceptance(args) {
  const { buildAcceptanceSteps } = await import('./acceptance.mjs');
  return buildAcceptanceSteps(args);
}
export const cancelRun = runner.cancelRun;
export const recoverRuns = runner.recoverRuns;
export const listRuns = runner.listRuns;

export function listPrograms() {
  return registryListPrograms();
}

/** 全部规范能力 ID（统一单表；含 native / llm / mcp）。 */
export function listCapabilities() {
  return registryListCapabilities();
}

/** 兼容视图：旧「内置动作」= native provider 的能力（旧 ID）。 */
export function listBuiltins() {
  return registryListBuiltins();
}

/** 兼容视图：旧「函数」= llm provider 的能力（旧 ID）。 */
export function listLlmCapabilities() {
  return registryListLlmCapabilities();
}

/** 显式注册/注销远程能力（MCP Client 管理器使用）。 */
export { registerCapability, registerBuiltin, unregisterCapability, hasCapability, CAPABILITY_ALIASES, canonicalCapabilityId, legacyIdsOf } from './registry.mjs';

/** 统一调用入口（MCP capability_invoke / CLI capability invoke 用）。 */
export { invokeCapability, dispatchProvider } from '../providers/invoke.mjs';

// provider 集合与契约视图（新模型的主视图）
export function describeContracts() {
  return registryListCapabilities().map((id) => {
    const def = getCapability(id);
    return { ...contractView(def), summary: summaryOf(def) };
  });
}

// 给 CLI / MCP 用的只读视图：带上标题/步数/边界，不改动上面两个只返回 id 数组的约定
export function describePrograms() {
  return registryListPrograms().map((id) => {
    const program = getProgram(id);
    return {
      id,
      title: program.manifest?.title ?? '',
      version: program.manifest?.version ?? '',
      steps: program.steps.length,
    };
  });
}

// 一句话摘要：list 摘要模式用。先看能力自己声明的 summary，再看服务端摘要表。
const SUMMARIES = {
  'filesystem.read_file': '任意文件读成 base64 + 字节数 + sha256',
  'filesystem.write_file': '写入本次运行的暂存区（staging），只收 base64',
  'filesystem.list_directory': '发现工作区里的文件：深度、类型、名称过滤、分页；不读内容',
  'filesystem.append_file': '往暂存区文件尾部追加（JSONL/日志），不覆盖，回前后大小',
  'filesystem.move_path': '工作区内移动文件/目录；同名默认改版本号，可覆盖前备份',
  'filesystem.delete_path': '删除进回收站（.agent-toolkit/trash/<runId>）并写清单，可恢复',
  'filesystem.restore_path': '把回收站里的文件搬回原位；原位置有东西时存成 .restored',
  'filesystem.promote_file': '把暂存区文件交付出去（默认 output/<runId>，给 to 可落工作区根）',
  'process.run': '在 Toolkit 工作区内执行结构化进程命令（参数数组、超时、取消）',
  'text.decode': 'base64 → 文本，非法 UTF-8 报 NOT_UTF8',
  'text.encode': '文本 → base64 + 字节数 + sha256',
  'text.replace': '按锚点改文本，返回改后全文与次数',
  'text.merge': '多段文本按分隔符合并成一段',
  'text.slice': '按标题或行号从长文里切一段',
  'text.diff': '两段文本的统一 diff：增删改行数与逐行内容',
  'text.strip_fence': '剥掉代码块围栏，按标记截出指定段',
  'text.split_lines': '文本 → 条目数组（去空行、去项目符号）',
  'text.fill_template': '把值填进 {{名字}} 模板；数组按行拼接',
  'data.json.get': '按 JSON Pointer 或点路径取 JSON 字段',
  'data.json.set': '按路径 set / create / delete JSON 字段（操作类型必须显式）',
  'data.csv.parse': '真 CSV 解析：引号、字段内逗号与换行、BOM、列数不一致如实报',
  'data.csv.build': '二维数组/对象数组 → CSV，必要时加引号，可带 BOM',
  'data.array.transform': '数组过滤、排序、去重、取字段（白名单操作符，无表达式）',
  'data.verify': '机械判定：字节数/字数/哈希/包含与排除/JSON 结构',
  'data.verify_number': '数值判：阈值、区间、期望值与误差范围',
  'document.extract': 'PDF / DOCX / XLSX → 结构化文本（页、段落、表格、工作表）',
  'generation.extract': '把材料压成要点；给 schema 则做结构化抽取，输出 data',
  'generation.draft': '把材料排成成稿；超过 maxChars 自动重写一次',
  'generation.draw': '画一张 SVG（原样文本，剥壳交给 text.strip_fence）',
  'generation.animate': '画一张会动的 SVG（SMIL 或 @keyframes）',
  'generation.judge': '按验收清单做语义判定；可带 reference 对照原文',
};

/** 能力的一句话摘要：先看能力自己声明的 summary，再看服务端摘要表。 */
export function summaryOf(contract) {
  const own = typeof contract.summary === 'string' ? contract.summary.trim() : '';
  if (own !== '') return own;
  return SUMMARIES[contract.id] ?? '';
}

function brief(contract, viewId = contract.id) {
  const inputProps = contract.inputSchema?.properties ?? {};
  const required = contract.inputSchema?.required ?? Object.keys(inputProps);
  const outputs = Object.keys(contract.outputSchema?.properties ?? {});
  return {
    id: viewId,
    summary: summaryOf(contract),
    needs: required,
    optional: Object.keys(inputProps).filter((key) => !required.includes(key)),
    gives: outputs,
    provider: { type: contract.provider?.type ?? 'native' },
    exposure: contract.exposure ?? 'direct',
    ...(viewId !== contract.id ? { canonicalId: contract.id } : {}),
  };
}

function full(contract, viewId = contract.id) {
  return {
    ...contractView(contract),
    ...(viewId !== contract.id ? { id: viewId, canonicalId: contract.id } : {}),
    summary: summaryOf(contract),
    needs: contract.inputSchema?.required ?? Object.keys(contract.inputSchema?.properties ?? {}),
    gives: Object.keys(contract.outputSchema?.properties ?? {}),
  };
}

// legacyId：functions / builtins 两个旧视图使用旧 ID（extract、read-file），旧 Agent 不用改；
// capabilities 是统一新视图（规范 ID + legacyIds）。
function legacyOf(contract) {
  return contract.legacyIds?.[0] ?? contract.id;
}

export function describeCapabilities() {
  return registryListCapabilities().map((id) => {
    const def = getCapability(id);
    return { ...contractView(def), summary: summaryOf(def), needs: def.inputSchema?.required ?? [], gives: Object.keys(def.outputSchema?.properties ?? {}) };
  });
}

/** 兼容视图：native provider 的能力（规范 ID）。 */
export function describeBuiltins() {
  return registryListBuiltins().map((id) => getBuiltin(id)).map((def) => ({
    ...contractView(def),
    summary: summaryOf(def),
    needs: def.inputSchema?.required ?? [],
    gives: Object.keys(def.outputSchema?.properties ?? {}),
  }));
}

export function describeAll(detail = 'summary') {
  const all = registryListCapabilities().map((id) => getCapability(id));
  const isLlm = (def) => def.provider?.type === 'llm';
  const make = detail === 'full' ? full : brief;
  return {
    capabilities: all.map((def) => make(def)),
    // 兼容视图：functions = LLM provider（旧「函数」）、builtins = native provider（旧「内置动作」）
    functions: all.filter(isLlm).map((def) => make(def, legacyOf(def))),
    builtins: all.filter((def) => !isLlm(def)).map((def) => make(def, legacyOf(def))),
  };
}

// 查一条程序（workflow）的步骤
export function describeProgramOne(id) {
  const program = getProgram(id);
  return {
    id,
    title: program.manifest?.title ?? '',
    version: program.manifest?.version ?? '',
    steps: program.steps.map((step) => ({ id: step.id, capability: step.capability, input: step.input, ...(step.map !== undefined ? { map: step.map } : {}) })),
  };
}

export function describeOne(id, detail = 'full') {
  const contract = getCapability(id);
  if (detail === 'full') return full(contract);
  return brief(contract);
}

// ---------------- MCP Client（外部 MCP Server → 统一 Capability） ----------------
let activeMcpManager = null;

export function getMcpManager() {
  return activeMcpManager;
}

/**
 * 初始化当前进程的 MCP Client Manager（连接配置里 enabled:true 的 Server，
 * 把远程工具注册为 mcp.<server>.<tool> Capability）。
 * options 透传 createMcpClientManager：config / configPath / allowPrivateNetwork / connect / log。
 */
export async function initMcp(options = {}) {
  if (activeMcpManager && options.force !== true) return activeMcpManager;
  if (activeMcpManager && options.force === true) {
    await activeMcpManager.closeAll().catch(() => {});
  }
  const { createMcpClientManager } = await import('../mcp/client/index.mjs');
  const { setMcpManager } = await import('../providers/mcp.mjs');
  activeMcpManager = createMcpClientManager({
    projectRoot: PROJECT_ROOT,
    workshopRoot: workspaceRoot() ?? undefined,
    ...options,
  });
  setMcpManager(activeMcpManager);
  if (options.connect !== false) await activeMcpManager.connectAll().catch(() => {});
  return activeMcpManager;
}

export async function closeMcp() {
  if (!activeMcpManager) return;
  await activeMcpManager.closeAll().catch(() => {});
  activeMcpManager = null;
}

export function mcpStatus(serverId) {
  if (!activeMcpManager) return { configured: false, servers: [] };
  return activeMcpManager.status(serverId);
}

/** 当前工作区根（env WORKSPACE_DIR，旧名 WORKSHOP_DIR 兼容；没绑工作区返回 null）。 */
export function workspaceRoot() {
  return currentWorkspaceRoot();
}

/** 兼容旧名。 */
export function workshopRoot() {
  return workspaceRoot();
}

/** 一个能力的 exposure（供 capability_list 过滤）。 */
export function exposureOf(id) {
  return getCapability(id).exposure ?? 'direct';
}
