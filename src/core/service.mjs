// 唯一对外入口：注册内置能力、扫程序目录加载程序、把 runner 的动作转出去。
// 上层（CLI、将来的 MCP）只认这几个方法，不直接碰 registry / runner。
//
// 程序目录可以有多个：工具箱自带的全局工装库 + 车间本地的 programs/。
// 同 id 时后加载的（车间本地）覆盖先加载的（全局），这样车间能改工装而不动全局库。
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadInstances } from './instances.mjs';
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

// 工人（函数）：会调模型的那五个。委员只能挑这些组成工序。
// 判据：函数 = 内含一次模型调用；不调模型的不是工人，是执行器的动作。
registerCapability(extractContract.id, extractContract);
registerCapability(draftContract.id, draftContract);
registerCapability(drawContract.id, drawContract);
registerCapability(animateContract.id, animateContract);
registerCapability(judgeContract.id, judgeContract);

// 内置动作：执行器的语法（读写、编解码、拼模板、切行、剥壳、结构校验）。
// 它们不进工人表，但仍要守边界、可被工序引用——没有它们，模型步骤之间无法交接。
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

// 程序根目录：全局在前，车间本地在后（后加载的覆盖同 id）
function programRoots() {
  const roots = [GLOBAL_PROGRAMS_DIR];
  const extra = process.env.MY_WORKSHOP_PROGRAMS_DIR;
  if (extra) {
    const resolved = path.resolve(extra);
    if (!roots.includes(resolved)) roots.push(resolved);
  }
  return roots;
}

// 影子加载：扫每个根目录下的子目录，manifest.json + program.json 齐全才算一个程序
// onError：装错一个工序不要拖死整张清单（面板一个进程要看多个车间），把错误交给调用方报出来。
async function loadPrograms(onError) {
  // 实例表按数据根读一次就够；工序里写 use 的步骤在这一层展开成 capability + input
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

await loadPrograms();

/**
 * 按当前环境变量重新装载工序表（能力不动）。
 * 面板服务多个车间，每处理一个车间前调一次；装不成功的工序只进 errors，不进表。
 * 返回 [{ program, error }]。
 */
export async function reloadPrograms() {
  const errors = [];
  clearPrograms();
  await loadPrograms((err, dir) => errors.push({ program: path.basename(dir), error: String(err?.message ?? err) }));
  return errors;
}

export const startRun = runner.startRun;
export const resumeRun = runner.resumeRun;
export const inspectRun = runner.inspectRun;
export const getResult = runner.getResult;
export const waitRun = runner.waitRun;
export const compareRuns = runner.compareRuns;

/** 车间表现：最近 days 天的运行摘要里聚合能力、模型与按天数据。 */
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

export function listCapabilities() {
  return registryListCapabilities();
}

export function listBuiltins() {
  return registryListBuiltins();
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

// 一句话摘要：list 摘要模式用。委员先看这一层，需要细节再查单个。
const SUMMARIES = {
  'read-file': '任意文件读成 base64 + 字节数 + sha256',
  'write-file': '写入本次运行的暂存区（staging），只收 base64',
  'decode-text': 'base64 → 文本，非法 UTF-8 报 NOT_UTF8',
  'encode-text': '文本 → base64 + 字节数 + sha256',
  'promote-file': '把暂存区文件交付出去（默认 output/<runId>，给 to 可落车间根）',
  'verify-data': '机械判定：字节数/字数/哈希/包含与排除/JSON 结构',
  'strip-fence': '剥掉代码块围栏，按标记截出指定段',
  'split-lines': '文本 → 条目数组（去空行、去项目符号）',
  'fill-template': '把值填进 {{名字}} 模板；数组按行拼接',
  'merge-text': '多段文本按分隔符合并成一段',
  'slice-text': '按标题或行号从长文里切一段',
  'replace-text': '按锚点改文本，返回改后全文与次数',
  'verify-number': '数值判：阈值、区间、期望值与误差范围',
  // 第二阶段新增
  'list-dir': '发现工作区里的文件：深度、类型、名称过滤、分页；不读内容',
  'extract-document': 'PDF / DOCX / XLSX → 结构化文本（页、段落、表格、工作表）',
  'append-file': '往暂存区文件尾部追加（JSONL/日志），不覆盖，回前后大小',
  'diff-text': '两段文本的统一 diff：增删改行数与逐行内容',
  // 第三阶段新增
  'json-get': '按 JSON Pointer 或点路径取 JSON 字段',
  'json-set': '按路径 set / create / delete JSON 字段（操作类型必须显式）',
  'csv-parse': '真 CSV 解析：引号、字段内逗号与换行、BOM、列数不一致如实报',
  'csv-build': '二维数组/对象数组 → CSV，必要时加引号，可带 BOM',
  'array-transform': '数组过滤、排序、去重、取字段（白名单操作符，无表达式）',
  'move-path': '工作区内移动文件/目录；同名默认改版本号，可覆盖前备份',
  'delete-path': '删除进回收站（.my-workshop/trash/<runId>）并写清单，可恢复',
  'restore-path': '把回收站里的文件搬回原位；原位置有东西时存成 .restored',
  extract: '把材料压成要点；给 schema 则做结构化抽取，输出 data',
  draft: '把材料排成成稿；超过 maxChars 自动重写一次',
  draw: '画一张 SVG（原样文本，剥壳交给 strip-fence）',
  animate: '画一张会动的 SVG（SMIL 或 @keyframes）',
  judge: '按验收清单做语义判定；可带 reference 对照原文',
};

/** 能力的一句话摘要：先看能力自己声明的 summary，再看服务端摘要表。
 *  为什么要两处：新能力如果只加代码不加摘要，list 里就是一条空话，
 *  Agent 只能去读 schema 猜用途——那等于「能调但不知道怎么用」。 */
export function summaryOf(contract) {
  const own = typeof contract.summary === 'string' ? contract.summary.trim() : '';
  if (own !== '') return own;
  return SUMMARIES[contract.id] ?? '';
}

function brief(contract) {
  const inputProps = contract.inputSchema?.properties ?? {};
  const outputs = Object.keys(contract.outputSchema?.properties ?? {});
  return {
    id: contract.id,
    summary: summaryOf(contract),
    needs: contract.inputSchema?.required ?? Object.keys(inputProps),
    optional: Object.keys(inputProps).filter((key) => !(contract.inputSchema?.required ?? []).includes(key)),
    gives: outputs,
  };
}

export function describeCapabilities() {
  return registryListCapabilities().map((id) => getCapability(id));
}

// 内置动作的只读视图：形状与函数相同，但 list 里单列，不占工人名额。
export function describeBuiltins() {
  return registryListBuiltins().map((id) => getBuiltin(id));
}

// list 的两种视图：summary 只给「要什么、给什么」，full 才带完整 schema。
export function describeAll(detail = 'summary') {
  if (detail === 'full') {
    const full = (contract) => ({
      id: contract.id,
      summary: summaryOf(contract),
      boundary: contract.boundary,
      effect: contract.effect,
      writes: contract.writes,
      reversible: contract.reversible,
      timeoutMs: contract.timeoutMs ?? null,
      inputSchema: contract.inputSchema,
      outputSchema: contract.outputSchema,
    });
    return {
      functions: registryListCapabilities().map((id) => full(getCapability(id))),
      builtins: registryListBuiltins().map((id) => full(getBuiltin(id))),
    };
  }
  return {
    functions: registryListCapabilities().map((id) => brief(getCapability(id))),
    builtins: registryListBuiltins().map((id) => brief(getBuiltin(id))),
  };
}

// 查一条程序（工序）的步骤——委员看示例时最需要的就是「别人怎么写的」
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
  const contract = (() => {
    try { return getCapability(id); } catch { return getBuiltin(id); }
  })();
  if (detail === 'full') {
    return {
      id: contract.id,
      summary: summaryOf(contract),
      boundary: contract.boundary,
      effect: contract.effect,
      writes: contract.writes,
      reversible: contract.reversible,
      timeoutMs: contract.timeoutMs ?? null,
      inputSchema: contract.inputSchema,
      outputSchema: contract.outputSchema,
    };
  }
  return brief(contract);
}
