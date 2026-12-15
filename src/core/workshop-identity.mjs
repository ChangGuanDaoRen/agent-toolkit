// 工作区身份：从「一条扫描结果」算出稳定的 id、裸 slug 别名与歧义集合。
//
// 单独成一个文件是为了能直接单测：面板是启动脚本，import 它会去监听端口，
// 而 id 规则（重名后缀、显式 id 冲突、哈希撞车）恰恰是最需要拿边界数据反复验证的部分。
//
// 三条规则：
//   1. 全部基于**本次**扫描结果计算，不继承上一轮的歧义状态——
//      删掉一个重名工作区之后，剩下那个必须恢复用短 slug 访问；删光之后不能残留歧义。
//   2. 同名（basename 相同）→ 加路径哈希后缀；短哈希撞车就逐级延长，实在不行明确失败。
//   3. 显式 id（workshops.json）必须全局唯一；与自动 id 撞车也明确失败，不静默覆盖。
import crypto from 'node:crypto';
import path from 'node:path';

export function slugOf(dir) {
  return path.basename(dir).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '') || 'workshop';
}

/** 工作区 id 冲突：宁可失败并说清是哪两条路径，也不要让两条工作区悄悄共用一个 id。 */
export class WorkshopIdConflict extends Error {
  constructor(message, paths = []) {
    super(message);
    this.name = 'WorkshopIdConflict';
    this.code = 'WORKSHOP_ID_CONFLICT';
    this.paths = paths;
  }
}

/** 默认的路径身份后缀：sha256(路径) 的前 N 位十六进制。 */
export function defaultPathTag(dir, length = 4) {
  return crypto.createHash('sha256').update(String(dir)).digest('hex').slice(0, length);
}

/**
 * 给每条工作区分配 id。
 * @param entries [{ path, name, explicitId?, ... }]
 * @param options.hashTag (dir, length) => string，测试可注入一个会撞车的实现
 * @returns { entries（带 id）, alias: Map<slug,id>, ambiguous: Set<slug> }
 * 冲突时抛 WorkshopIdConflict，且**不修改**调用方的数组（内部先复制）。
 */
export function assignIds(input, { hashTag = defaultPathTag } = {}) {
  const entries = input.map((entry) => ({ ...entry }));
  const bySlug = new Map();
  for (const entry of entries) {
    const slug = slugOf(entry.path);
    if (!bySlug.has(slug)) bySlug.set(slug, []);
    bySlug.get(slug).push(entry);
  }

  // 1) 显式 id 先占位：两个自动 id 一样还能延长后缀，两个显式 id 一样只能让人改配置。
  const explicit = new Map();
  for (const entry of entries) {
    if (entry.explicitId === null || entry.explicitId === undefined) continue;
    const id = String(entry.explicitId);
    if (id === '') throw new WorkshopIdConflict('workshops.json 里有工作区的 id 是空字符串', [entry.path]);
    const previous = explicit.get(id);
    if (previous) {
      throw new WorkshopIdConflict(
        `workshops.json 里两个工作区用了同一个 id「${id}」：${previous.path} 与 ${entry.path}。改掉其中一个 id。`,
        [previous.path, entry.path],
      );
    }
    explicit.set(id, entry);
  }

  // 2) 自动 id：先给候选，再对撞车的延长后缀。
  const auto = entries.filter((entry) => entry.explicitId === null || entry.explicitId === undefined);
  for (const entry of entries) {
    if (entry.explicitId !== null && entry.explicitId !== undefined) { entry.id = String(entry.explicitId); continue; }
    const slug = slugOf(entry.path);
    entry.id = bySlug.get(slug).length > 1 ? `${slug}-${hashTag(entry.path, 4)}` : slug;
  }
  let tagLength = 4;
  for (let round = 0; round < 7; round += 1) {
    const seen = new Map();
    for (const entry of auto) {
      if (!seen.has(entry.id)) seen.set(entry.id, []);
      seen.get(entry.id).push(entry);
    }
    const clashes = [...seen.values()].filter((group) => group.length > 1);
    if (!clashes.length) break;
    tagLength += 2;
    if (tagLength > 16) {
      throw new WorkshopIdConflict(
        `工作区 id 仍然冲突（路径哈希已延长到 ${tagLength - 2} 位）：${clashes[0].map((item) => item.path).join(' 与 ')}`,
        clashes[0].map((item) => item.path),
      );
    }
    for (const group of clashes) {
      for (const entry of group) entry.id = `${slugOf(entry.path)}-${hashTag(entry.path, tagLength)}`;
    }
  }

  // 3) 自动 id 撞上显式 id：不静默覆盖，直接报给人。
  for (const entry of auto) {
    const clash = explicit.get(entry.id);
    if (clash) {
      throw new WorkshopIdConflict(
        `工作区 id 冲突：自动生成的「${entry.id}」（${entry.path}）与 workshops.json 里显式指定的 id（${clash.path}）重复。改一个 id，或给目录改名。`,
        [clash.path, entry.path],
      );
    }
  }

  // 4) 别名与歧义：都只看本次结果。
  const alias = new Map();
  const ambiguous = new Set();
  for (const [slug, group] of bySlug) {
    if (group.length === 1) alias.set(slug, group[0].id);
    else ambiguous.add(slug);
  }
  return { entries, alias, ambiguous };
}
