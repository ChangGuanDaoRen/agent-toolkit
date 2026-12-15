// Provider 注册表：provider 决定实际执行方式（native / llm / mcp）。
// Registry（core/registry.mjs）只存合同；这里负责把合同分派到对应实现。
import { invokeNative } from './native.mjs';
import { invokeLlm } from './llm.mjs';
import { invokeMcp } from './mcp.mjs';

const providers = new Map([
  ['native', { type: 'native', invoke: invokeNative }],
  ['llm', { type: 'llm', invoke: invokeLlm }],
  ['mcp', { type: 'mcp', invoke: invokeMcp }],
]);

export function getProvider(type) {
  return providers.get(type) ?? null;
}

export function registerProvider(type, invoke) {
  if (typeof type !== 'string' || type === '') throw new Error('PROVIDER_INVALID:type');
  if (typeof invoke !== 'function') throw new Error(`PROVIDER_INVALID:${type}`);
  providers.set(type, { type, invoke });
}

export function listProviders() {
  return [...providers.keys()];
}
