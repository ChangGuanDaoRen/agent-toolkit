// 工作区目录布局：新约定 `.agent-toolkit/`（数据根）与 `workflows/`（工作流目录），
// 旧约定 `.my-workshop/` 与 `programs/` 继续可读（兼容原有工作区与历史 run）。
// 只有新工作区才创建 `.agent-toolkit/`；已存在的旧工作区不会被静默改名（迁移见 scripts/migrate-workshop.mjs）。
import fs from 'node:fs';
import path from 'node:path';
import { setEnv, getEnv } from './env.mjs';

export const WORKSPACE_DIR = '.agent-toolkit';
export const LEGACY_WORKSPACE_DIR = '.my-workshop';
export const RESERVED_DIRS = [WORKSPACE_DIR, LEGACY_WORKSPACE_DIR];

/** 工作区的数据根：`.agent-toolkit` → `.my-workshop` → `data/runs` → 默认新目录 `.agent-toolkit`。 */
export function dataRootOf(dir) {
  const root = path.resolve(dir);
  const next = path.join(root, WORKSPACE_DIR);
  if (fs.existsSync(next)) return next;
  const legacy = path.join(root, LEGACY_WORKSPACE_DIR);
  if (fs.existsSync(legacy)) return legacy;
  const plain = path.join(root, 'data');
  if (fs.existsSync(path.join(plain, 'runs'))) return plain;
  return next;
}

/** 工作区的工作流目录：`workflows/` 存在用新的，否则旧 `programs/`。 */
export function workflowsDirOf(dir) {
  const root = path.resolve(dir);
  const next = path.join(root, 'workflows');
  if (fs.existsSync(next)) return next;
  return path.join(root, 'programs');
}

/** 把工作区的目录写进环境变量（新旧名字一起写，读方以新名为准）。 */
export function applyWorkspaceEnv(workspaceRoot) {
  const root = path.resolve(workspaceRoot);
  const dataDir = dataRootOf(root);
  const programsDir = workflowsDirOf(root);
  // 新名 WORKSPACE_DIR 为主，旧名 WORKSHOP_DIR 双写兼容（读取方以新名为准）
  setEnv('WORKSPACE_DIR', root);
  setEnv('WORKSHOP_DIR', root);
  setEnv('DATA_DIR', dataDir);
  setEnv('PROGRAMS_DIR', programsDir);
  return { root, dataDir, programsDir };
}

/** 当前工作区根（新名 WORKSPACE_DIR 优先，旧名 WORKSHOP_DIR 兼容）。 */
export function currentWorkspaceRoot() {
  return getEnv('WORKSPACE_DIR') ?? getEnv('WORKSHOP_DIR') ?? null;
}

/** 工作区是否「像」一个 agent-toolkit 工作区（用于自动发现与迁移检查）。 */
export function looksLikeWorkspace(dir) {
  for (const name of [WORKSPACE_DIR, LEGACY_WORKSPACE_DIR, 'workflows', 'programs']) {
    if (fs.existsSync(path.join(dir, name))) return true;
  }
  return fs.existsSync(path.join(dir, 'data', 'runs'));
}
