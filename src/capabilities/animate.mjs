// 函数「作动画」：把一句描述做成一枚**会动的** SVG。
// 和「作图」同属「生」这一种抽象，区别只在特化：这里要求画面包含时间轴与运动。
// 提示词写在这个文件里，是函数本体。
import { complete } from '../core/llm-client.mjs';

const SYSTEM = `你是矢量动画师，只输出一份可以直接播放的 SVG 文档。

输出契约：
1. 第一个字符是 <，最后一段是 </svg>，中间是完整文档；不带代码块、不带解释。
2. 根元素必须有 xmlns、viewBox，并给出与 viewBox 一致的 width/height。
3. 画面必须真的在动：至少有一处 <animate> / <animateTransform> / <set>，
   或者内嵌 <style> 里的 @keyframes + animation。只画静态图等于没完成。
4. 运动要有物理含义：轮子转、腿蹬、身体起伏、背景后移——至少两处，且互相配合。
5. 每一块形状都要有明确用途；先画背景与大形，再画结构，最后画细节。
6. 主体至少要有可辨认的解剖结构：头、躯干、四肢；该有眼睛和嘴的要有。
7. 颜色用有限的几组；同一类部件全篇同色。

禁止：
- 不许用矩形、圆形堆一个大概意思就交。
- 不许出现文字、占位符、被注释掉的草稿。
- 不许引用外部资源（图片、字体、脚本）。
- 不许只在一处加一个无关的闪烁动画来充数。`;

export async function run(input, ctx) {
  const scene = input?.scene;
  const width = Number(input?.width) > 0 ? Math.floor(Number(input.width)) : 800;
  const height = Number(input?.height) > 0 ? Math.floor(Number(input.height)) : 600;
  const seconds = Number(input?.seconds) > 0 ? Number(input.seconds) : 4;
  const loop = input?.loop !== false;

  if (typeof scene !== 'string' || scene.trim() === '') throw new Error('ANIMATE_NO_SCENE');

  const user = [
    `画什么：${scene.trim()}`,
    `画布：${width} x ${height}`,
    `时长：约 ${seconds} 秒`,
    `循环：${loop ? '是' : '否'}`,
    '要让人一眼看出它在动，并且动得对（不是随机闪烁）。',
  ].join(String.fromCharCode(10));

  const result = await complete({
    system: SYSTEM,
    user,
    ...(typeof input?.model === 'string' ? { model: input.model } : {}),
    ...(typeof input?.role === 'string' ? { role: input.role } : {}),
    ...(typeof input?.maxTokens === 'number' ? { maxTokens: input.maxTokens } : {}),
    config: ctx?.config,
  });

  return {
    text: result.text.trim(),
    bytes: Buffer.byteLength(result.text.trim()),
    width,
    height,
    seconds,
    loop,
    model: result.model,
    usage: result.usage,
    promptSha256: result.promptSha256,
    outputSha256: result.outputSha256,
  };
}

export const contract = {
  id: 'animate',
  boundary: 'transform',
  effect: 'net',
  reversible: true,
  writes: false,
  timeoutMs: 420_000,
  inputSchema: {
    type: 'object',
    required: ['scene'],
    additionalProperties: false,
    properties: {
      scene: { type: 'string', description: '画什么、怎么动' },
      width: { type: 'number', minimum: 1 },
      height: { type: 'number', minimum: 1 },
      seconds: { type: 'number', minimum: 0.5, description: '动画时长，默认 4 秒' },
      loop: { type: 'boolean', description: '是否循环，默认 true' },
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
      seconds: { type: 'number', minimum: 0 },
      loop: { type: 'boolean' },
      model: { type: 'string' },
      usage: { type: 'object' },
      promptSha256: { type: 'string' },
      outputSha256: { type: 'string' },
    },
  },
  run,
};
