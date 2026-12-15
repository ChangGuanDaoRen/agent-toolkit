// Workspace 身份（新名入口）。实现保留在 workshop-identity.mjs（历史导入兼容，不删除旧文件）。
// 新代码用 './workspace-identity.mjs'；旧代码继续用 './workshop-identity.mjs' 也能工作。
export { slugOf, WorkshopIdConflict, defaultPathTag, assignIds } from './workshop-identity.mjs';
