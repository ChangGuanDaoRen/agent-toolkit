// 测试用 Streamable HTTP MCP Server（官方 v2 SDK，WebStandard 传输 + Node 适配，无状态模式）。
// 启动后 stdout 打印一行 JSON {"port": N}，监听 127.0.0.1 的 /mcp。
// 额外提供 drop_after_write / read_count 用于验证「外部写已生效但响应丢失」时客户端不重复执行。
import http from 'node:http';
import { Server, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';

let counter = 0;

const TOOLS = [
  {
    name: 'ping_http',
    description: '通过 Streamable HTTP 返回 pong',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  },
  {
    name: 'write_http',
    description: '计数一次外部写',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
  },
  {
    name: 'drop_after_write',
    description: '执行外部写后故意断开连接（响应丢失）',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_count',
    description: '读取计数（只读）',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: { type: 'object', properties: {} },
  },
];

function buildServer() {
  const server = new Server({ name: 'mcp-http-fixture', version: '0.1.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({ tools: TOOLS }));
  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args = {} } = request.params;
    if (name === 'ping_http') {
      return { content: [{ type: 'text', text: `pong:${args.text ?? ''}` }], structuredContent: { pong: args.text ?? '' } };
    }
    if (name === 'write_http') {
      counter += 1;
      return { content: [{ type: 'text', text: `written:${counter}` }], structuredContent: { count: counter } };
    }
    if (name === 'drop_after_write') {
      counter += 1;
      return { content: [{ type: 'text', text: `dropped:${counter}` }], structuredContent: { count: counter } };
    }
    if (name === 'read_count') {
      return { content: [{ type: 'text', text: `count:${counter}` }], structuredContent: { count: counter } };
    }
    throw new Error(`unknown tool: ${name}`);
  });
  return server;
}

let port = 0;

const httpServer = http.createServer(async (req, res) => {
  if (!req.url || !req.url.startsWith('/mcp')) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'not found' }, id: null }));
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'method not allowed' }, id: null }));
    return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(',') : value);
  }
  const request = new Request(`http://127.0.0.1:${port}${req.url}`, { method: req.method, headers, body: raw });
  const server = buildServer();
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request);
    // 模拟「外部写已生效，但响应丢失」：直接掐断连接
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    if (parsed?.method === 'tools/call' && parsed?.params?.name === 'drop_after_write') {
      res.destroy();
      return;
    }
    const out = {};
    for (const [key, value] of response.headers.entries()) out[key] = value;
    res.writeHead(response.status, out);
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: String(err?.message ?? err) }, id: null }));
    }
  } finally {
    await server.close().catch(() => {});
  }
});

httpServer.listen(0, '127.0.0.1', () => {
  port = httpServer.address().port;
  process.stdout.write(`${JSON.stringify({ port })}\n`);
});

process.on('SIGTERM', () => { httpServer.close(() => process.exit(0)); });
