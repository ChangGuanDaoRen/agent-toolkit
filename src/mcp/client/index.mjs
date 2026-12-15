// MCP Client 入口：外部 MCP Server 配置加载 + 连接管理。
export {
  createMcpClientManager,
} from './manager.mjs';
export {
  loadMcpConfig,
  resolveMcpConfigPaths,
  sanitizeServer,
  assertSafeHttpUrl,
  isPrivateHost,
  validateServers,
  resolveServerSecrets,
  DEFAULT_MCP_CONFIG_NAME,
} from './config.mjs';
