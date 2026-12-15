// Workflow Runtime 外观层。
// 实现体在 src/core/runner.mjs（历史路径，测试与已有数据依赖它）；这里给出 Workflow 级的稳定接口，
// 让调用方不直接依赖内部文件位置。执行步骤统一经 providers/invoke.mjs 分派到 native / llm / mcp。
export {
  startRun,
  resumeRun,
  waitRun,
  cancelRun,
  inspectRun,
  getResult,
  recoverRuns,
  listRuns,
  compareRuns,
} from '../core/runner.mjs';

export const RUNTIME_MODULE = 'src/core/runner.mjs（Workflow Runtime 实现，经 src/workflows/runtime.mjs 对外）';
