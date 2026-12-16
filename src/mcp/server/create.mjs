// 用官方 MCP SDK v2（@modelcontextprotocol/server）建立 agent-toolkit MCP Server。
// 协议层（initialize / ping / tools/list / tools/call / 通知 / 版本协商）交给 SDK；
// 这里只注入工具清单与调用逻辑（mcp/server/tools.mjs）。
import { Server } from '@modelcontextprotocol/server';
import { TOOLS, callTool, textResult, structuredError } from './tools.mjs';

/** agent-toolkit 的 MCP 服务自述：独立执行引擎，不依赖特定 Agent Host。 */
export const INSTRUCTIONS = [
  'agent-toolkit（旧称 my-workshop）是面向多个 Agent Host 的通用能力与 Workflow 执行引擎（stdio，一个工作区一个进程，--workspace 或 --workshop 指定）。',
  '核心职责：统一 Capability Registry（native / llm / mcp Provider）、直接能力调用、Workflow 编译校验与运行、Detached Worker、审批策略、执行记录/恢复/验证与交付。',
  '能力分类：capability_list / capability_get 查询合同，capability_invoke 直接调用 exposure=direct 的能力；workflow_*（以及旧名 list / validate_program / run_inline / run_program / wait / resume / status / inspect / result / cancel / recover / compare / stats / acceptance）用于多步、并行或可恢复执行。',
  '使用注意：先 validate_program 预检再运行；workflow run/inline 默认等待最多 30 秒（上限 60 秒），可 wait 继续等；inspect/wait 的 steps[].output 是摘要，真值用 result 按步取；runId 只在所属工作区数据根下有意义。',
  '副作用与安全边界：文件写入按真实路径边界校验（staging/output/工作区），同一路径写入有锁；非幂等或未知 MCP 工具超时/断连报 OUTCOME_UNKNOWN，不自动重试，续跑需先核对；审批只来自可信运行环境注入的 approvalProvider，模型参数不能自批准；工具注解只是提示，信任/审批/幂等/暴露以本地 mcp-servers.json 策略为准。',
  '不支持：把每个能力挂成独立 MCP 工具、模型自批准、通用 Shell 执行、绕过 writeScope 的任意文件写入，也不负责全局规则、人格、长期记忆或 Agent 主循环。',
].join('\n');

export function createToolkitServer({ service, name = 'agent-toolkit', version = '0.3.0' } = {}) {
  if (!service) throw new Error('createToolkitServer: 需要 service');
  const server = new Server(
    { name, version },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  );

  server.setRequestHandler('tools/list', async () => ({ tools: TOOLS }));

  server.setRequestHandler('tools/call', async (request) => {
    const toolName = request?.params?.name;
    const args = request?.params?.arguments ?? {};
    try {
      const value = await callTool(service, toolName, args);
      return textResult(value);
    } catch (cause) {
      // 错误走统一结构（isError + structuredContent），与旧服务契约一致
      const payload = structuredError(cause);
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
        isError: true,
      };
    }
  });

  return server;
}
