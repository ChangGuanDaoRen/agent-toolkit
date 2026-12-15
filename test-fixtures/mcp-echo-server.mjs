// 测试用 stdio MCP Server（官方 SDK）：回显 / 写入计数 / 慢调用 / 失败，用来验证 MCP Client 层。
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const TOOLS = [
  {
    name: 'echo',
    description: '回显文本',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'note_write',
    description: '写一条笔记（有副作用，不可重复）',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
  },
  {
    name: 'slow',
    description: '延迟后返回',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: { type: 'object', properties: { ms: { type: 'number' } }, required: ['ms'] },
  },
  {
    name: 'fail',
    description: '总是抛错',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: { type: 'object', properties: {} },
  },
];

let writes = 0;

const server = new Server({ name: 'mcp-echo-fixture', version: '0.1.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  if (name === 'echo') {
    return {
      content: [{ type: 'text', text: `echo:${args.text ?? ''}` }],
      structuredContent: { echo: args.text ?? '' },
    };
  }
  if (name === 'note_write') {
    writes += 1;
    if (args.note === 'fail') {
      return { content: [{ type: 'text', text: `note write failed after ${writes}` }], isError: true };
    }
    return {
      content: [{ type: 'text', text: `written:${args.note}:${writes}` }],
      structuredContent: { written: args.note, writes },
    };
  }
  if (name === 'slow') {
    const ms = Number(args.ms) || 0;
    await new Promise((resolve) => setTimeout(resolve, ms));
    return { content: [{ type: 'text', text: `slept:${ms}` }] };
  }
  if (name === 'fail') {
    throw new Error('fixture-boom');
  }
  throw new Error(`unknown tool: ${name}`);
});

await server.connect(new StdioServerTransport());
