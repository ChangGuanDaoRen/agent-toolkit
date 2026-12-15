// 统一 Capability 调用入口。
// Workflow Runtime 用 dispatchProvider（自己掌握超时/重试/校验）；
// MCP Server / CLI 的直接调用用 invokeCapability（带策略检查、输入输出校验、归一化结果）。
import { getExecutable } from '../core/registry.mjs';
import { evaluatePolicy } from '../core/policy.mjs';
import { validate } from '../core/validate.mjs';
import { getProvider } from './registry.mjs';

export function providerTypeOf(capability) {
  return capability?.provider?.type ?? 'native';
}

/** 不做策略/校验的分派（runner 已经做过自己的校验与超时控制）。 */
export async function dispatchProvider(capability, input, ctx = {}) {
  const type = providerTypeOf(capability);
  const provider = getProvider(type);
  if (!provider) {
    const err = new Error(`UNKNOWN_PROVIDER:${type}`);
    err.retryable = false;
    throw err;
  }
  return provider.invoke(capability, input, ctx);
}

/**
 * 直接调用一个 Capability（按 ID，旧 ID 走别名）。
 * 返回归一化结果：{ ok, capabilityId, provider, result?, error?, meta }
 * 不抛异常（错误进 error 字段），供 MCP capability_invoke / CLI 使用。
 */
export async function invokeCapability(id, input = {}, ctx = {}, options = {}) {
  let capability;
  try {
    capability = options.capability ?? getExecutable(id);
  } catch (error) {
    const message = String(error?.message ?? error);
    return {
      ok: false,
      capabilityId: null,
      provider: null,
      error: { code: message.split(':')[0] || 'ERROR', message, retryable: false },
      meta: { requestedId: id, durationMs: 0 },
    };
  }
  const type = providerTypeOf(capability);
  const started = Date.now();
  const baseMeta = {
    capabilityId: capability.id,
    requestedId: id,
    provider: type,
    effects: capability.effects ?? [],
    idempotency: capability.idempotency ?? 'unknown',
  };
  const mode = ctx.invokeMode ?? 'direct';
  try {
    // 统一策略评估（与 Workflow Step 同一套）：Exposure → 合同自洽 → Approval → 写边界上下文
    await evaluatePolicy({ capability, input: input ?? {}, ctx, mode });
    if (ctx.validateInput !== false && capability.inputSchema) validate(input ?? {}, capability.inputSchema);
    const result = await dispatchProvider(capability, input ?? {}, { ...ctx, invokeMode: mode });
    if (ctx.validateOutput !== false && capability.outputSchema) validate(result, capability.outputSchema);
    return {
      ok: true,
      capabilityId: capability.id,
      provider: type,
      result,
      meta: { ...baseMeta, durationMs: Date.now() - started, invokeMode: mode, policySource: capability.policySource ?? null },
    };
  } catch (error) {
    const message = String(error?.message ?? error);
    return {
      ok: false,
      capabilityId: capability.id,
      provider: type,
      error: {
        code: error?.code ?? (message.split(':')[0] || 'ERROR'),
        message,
        retryable: error?.retryable === true,
        ...(error?.hint ? { hint: error.hint } : {}),
      },
      meta: { ...baseMeta, durationMs: Date.now() - started },
    };
  }
}
