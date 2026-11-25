import type { ModelOverrides } from './modelMeta.ts';
import { modelTypeOf } from './modelMeta.ts';

/** 供应商 /models 中明确声明的能力；缺失字段不冒充接口声明。 */
export interface DiscoveredModel extends ModelOverrides {
  id: string;
  name?: string;
}

const positive = (...values: unknown[]): number | undefined =>
  values.find((v): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0);
const strings = (value: unknown): string[] | undefined => Array.isArray(value)
  ? [...new Set(value.filter((v): v is string => typeof v === 'string'))] : undefined;
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const flag = (...values: unknown[]): boolean | undefined =>
  values.find((v): v is boolean => typeof v === 'boolean');

/**
 * 输入模态：先取显式清单，再叠加布尔能力声明。
 *
 * `/models` 有三套常见形状：OpenAI 的 `modalities.input`、我们自己的 `capabilities.input`、
 * 以及 Mistral 系网关（如 qsl）的 `capabilities.vision|audio` 布尔位。只认前两种会让
 * 「接口明确说支持看图」等于没说 —— 于是 1M 上下文的视觉模型被当成纯文本，图片走转录、
 * 用例也预选不出 `vision`。
 */
function inputModalities(caps: Record<string, unknown>, modalities: Record<string, unknown>, raw: Record<string, unknown>): string[] | undefined {
  const declared = strings(caps.input) ?? strings(modalities.input) ?? strings(raw.inputCapabilities);
  const vision = flag(caps.vision, caps.image, raw.vision);
  const audio = flag(caps.audio, raw.audio_input);
  if (declared) {
    // 显式清单优先，但不与同一响应里的布尔位互相矛盾。
    return [...new Set([...declared, ...(vision ? ['image'] : []), ...(audio ? ['audio'] : [])])];
  }
  if (vision === undefined && audio === undefined) return undefined;
  return ['text', ...(vision ? ['image'] : []), ...(audio ? ['audio'] : [])];
}

export function parseDiscoveredModel(value: unknown): DiscoveredModel | null {
  if (typeof value === 'string') return value.trim() ? { id: value.trim() } : null;
  const raw = record(value);
  const id = raw.id ?? raw.name;
  if (typeof id !== 'string' || !id.trim()) return null;
  const limit = record(raw.limit);
  const modalities = record(raw.modalities);
  const caps = record(raw.capabilities);
  const tools = caps.tools ?? caps.function_calling ?? caps.tool_call ?? raw.tool_call ?? raw.toolCalling;
  const input = inputModalities(caps, modalities, raw);
  return {
    id: id.trim(),
    modelType: modelTypeOf(raw.type),
    name: typeof raw.name === 'string' ? raw.name.trim() : undefined,
    // `max_context_length`（Mistral 系）与 `context_length` 都是接口的显式声明。
    contextWindow: positive(limit.context, raw.context_window, raw.contextWindow, raw.max_context_length, raw.context_length),
    // Mistral 系不声明输出上限；`max_completion_tokens` / `max_output_tokens` 才是明确给的那一档。
    maxOutputTokens: positive(limit.output, raw.max_output_tokens, raw.maxOutputTokens, raw.max_completion_tokens, raw.maxCompletionTokens),
    inputCapabilities: input,
    outputCapabilities: strings(caps.output) ?? strings(modalities.output) ?? strings(raw.outputCapabilities),
    toolCalling: typeof tools === 'boolean' ? tools : undefined,
  };
}
