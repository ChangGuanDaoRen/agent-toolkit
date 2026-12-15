// 用官方 MCP SDK（@modelcontextprotocol/sdk）建立 agent-toolkit MCP Server。
// 协议层（initialize / ping / tools/list / tools/call / 通知 / 版本协商）交给 SDK；
// 这里只注入工具清单与调用逻辑（mcp/server/tools.mjs）。
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { TOOLS, callTool, textResult, structuredError } from './tools.mjs';

export function createToolkitServer({ service, name = 'agent-toolkit', version = '0.2.0' } = {}) {
  if (!service) throw new Error('createToolkitServer: 需要 service');
  const server = new Server(
    { name, version },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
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
