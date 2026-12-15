// LLM Provider：内部模型驱动能力（generation.extract / draft / draw / animate / judge）。
// 每个能力自己保有 Prompt、输入限制与输出解析；这里只做统一分派，把 signal 与
// 模型超时控制透传下去。模型配置（config.mjs / llm-client.mjs）与 Workflow Runtime 解耦。
export async function invokeLlm(capability, input, ctx = {}) {
  const execute = capability.execute ?? capability.run;
  if (typeof execute !== 'function') {
    const err = new Error(`CAPABILITY_CONTRACT_MISSING:run (${capability.id})`);
    err.retryable = false;
    throw err;
  }
  ctx?.signal?.throwIfAborted?.();
  return execute(input, ctx);
}
