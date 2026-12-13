// 函数「作图」：画一张矢量图，返回一份能直接打开的 SVG。
// 系统提示词写在这个函数里（解剖结构、遮挡关系、禁止占位图形）；调用方只给画什么、多大。
// 只产原样文本：剥代码块、截取 <svg> 是「化」，交给 strip-fence。
// boundary=transform、effect=net、可重试。
import { complete } from '../core/llm-client.mjs';

const SYSTEM = `你是矢量插画师，只输出一份可以直接打开的 SVG 文档。

输出契约：
1. 第一个字符是 <，最后一段是 </svg>，中间是完整文档；不带代码块、不带解释。
2. 根元素必须有 xmlns、viewBox，并给出与 viewBox 一致的 width/height。
3. 先画背景与大形，再画结构，最后画细节；后画的压住先画的，遮挡关系要对。
4. 每一块形状都要有明确用途：轮子要圆、辐条要连到轴心、车架要首尾相接、肢体要连在躯干上。
5. 主体至少要有可辨认的解剖结构：头、躯干、四肢，该有眼睛和嘴的要有。
6. 颜色用有限的几组（背景、主体、强调），同一类部件全篇同色。

禁止：
- 不许用矩形、圆形堆一个大概意思就交；每个部件都要能与它代表的东西对上。
- 不许出现文字、占位符、被注释掉的草稿。
- 不许引用外部资源（图片、字体、CSS、脚本）。
- 不许超出画布；重要部件不要贴边。`;

export async function run(input, ctx) {
  const scene = input?.scene;
  const width = Number(input?.width) > 0 ? Math.floor(Number(input.width)) : 800;
  const height = Number(input?.height) > 0 ? Math.floor(Number(input.height)) : 600;
  const style = input?.style;

  if (typeof scene !== 'string' || scene.trim() === '') throw new Error('DRAW_NO_SCENE');

  const user = [
    `画什么：${scene.trim()}`,
    `画布：${width} x ${height}`,
    typeof style === 'string' && style.trim() !== '' ? `风格：${style.trim()}` : '',
  ].filter(Boolean).join(String.fromCharCode(10));

  const result = await complete({
    system: SYSTEM,
    user,
    ...(typeof input?.model === 'string' ? { model: input.model } : {}),
    ...(typeof input?.role === 'string' ? { role: input.role } : {}),
    ...(typeof input?.maxTokens === 'number' ? { maxTokens: input.maxTokens } : {}),
    config: ctx?.config,
  });

  const text = result.text.trim();
  return {
    text,
    bytes: Buffer.byteLength(text),
    width,
    height,
    model: result.model,
    usage: result.usage,
    promptSha256: result.promptSha256,
    outputSha256: result.outputSha256,
  };
}

export const contract = {
  id: 'draw',
  boundary: 'transform',
  effect: 'net',
  reversible: true,
  writes: false,
  timeoutMs: 300_000,
  inputSchema: {
    type: 'object',
    required: ['scene'],
    additionalProperties: false,
    properties: {
      scene: { type: 'string', description: '画什么，要说清主体、动作、关系' },
      width: { type: 'number', minimum: 1, description: '画布宽，默认 800' },
      height: { type: 'number', minimum: 1, description: '画布高，默认 600' },
      style: { type: 'string', description: '风格偏好，可省' },
      model: { type: 'string' },
      role: { type: 'string', enum: ['general', 'reasoning', 'coding', 'vision', 'long_context', 'extraction', 'judge'], description: '任务级角色：按 config 的 llm.roles 选模型；显式给 model 时 model 优先' },
      maxTokens: { type: 'integer', minimum: 1 },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['text', 'bytes', 'width', 'height', 'model', 'usage'],
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
      bytes: { type: 'number', minimum: 0 },
      width: { type: 'number', minimum: 1 },
      height: { type: 'number', minimum: 1 },
      model: { type: 'string' },
      usage: { type: 'object' },
      promptSha256: { type: 'string' },
      outputSha256: { type: 'string' },
    },
  },
  run,
};
