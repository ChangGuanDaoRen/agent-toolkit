// Native Provider：本地确定性 JavaScript 能力，直接调用 execute（旧字段 run 指向同一函数）。
// 不经过 MCP，不做额外 I/O。
export async function invokeNative(capability, input, ctx = {}) {
  const execute = capability.execute ?? capability.run;
  if (typeof execute !== 'function') {
    const err = new Error(`CAPABILITY_CONTRACT_MISSING:run (${capability.id})`);
    err.retryable = false;
    throw err;
  }
  return execute(input, ctx);
}
