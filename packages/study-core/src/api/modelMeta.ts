/**
 * models.dev 提供供应商目录和模型能力；它不决定用户实际可用的连接凭据或
 * `/models` 返回的可用模型列表。
 * 优先使用当前供应商的精确条目；第三方连接缺失条目时自动匹配常用模型的官方目录。
 * 未知模型默认文本输入/输出、开启工具调用（与 OpenChamber 接入行为一致）。
 */

const API_URL = 'https://models.dev/api.json?type=all';
const CACHE_KEY = 'wangke-model-meta';
const TTL_MS = 10 * 60 * 1000;

/**
 * 缓存结构版本。**字段含义变了就得 +1**，老缓存必须整体作废而不是被误读。
 *
 * v2 → v3：键从裸模型 id 变成 `catalogId \0 modelId`。不升版本的话老缓存里那批无前缀的键
 * 会被当成「catalog 为空的数据」，命中不上任何查询（表现为「能力数据凭空失效」）。
 * v5：缓存全目录能力投影，不再要求登记供应商；未知模态/工具采用接入默认值，移除定价。
 * v7：同时缓存 models.dev 的供应商目录，用于设置页动态显示供应商。
 * v8：保留 effort:none 的关闭能力，不再把空 reasoning_options 猜成开关。
 * v9：记录 canonical_model_id（同名条目按同一底层模型取共识能力），通用 type 归一为 undefined。
 *
 * 导出它是因为**手写缓存夹具的测试要跟着它走**（scripts/e2e-agent-guard.mjs、
 * scripts/test-thinking-depth.mjs）：版本写错的话那份夹具会被当成过期缓存丢掉。
 */
export const MODEL_META_CACHE_VERSION = 9;

/**
 * 目录与接口都没声明输出上限时的**政策回退**，不是任何已知模型的硬上限。
 *
 * 定在 16384 而不是 8192：models.dev 全目录输出上限的 p10 就是 16384（9 成模型 ≥ 16384），
 * 8k 会让长回答在写页面/讲义时反复撞 `finish_reason: length`。真正的小窗模型仍受
 * `contextTokens - 1024` 收紧，所以抬高它不会让 8k 窗口的模型超窗。
 * 已知上限（目录声明、接口声明、用户配置）永远优先于这个值。
 */
export const DEFAULT_OUTPUT_TOKENS = 16384;
/** 上下文窗口完全未知时的历史估值；只用于裁剪历史，不冒充模型能力。 */
export const DEFAULT_CONTEXT_TOKENS = 131072;

/** models.dev 的供应商描述。凭据永远不在这里，也不会进入缓存。 */
export interface ModelProviderMeta {
  id: string;
  name: string;
  /** models.dev 的 API 地址；可能包含供应商要求用户替换的占位符。 */
  baseUrl?: string;
  npm?: string;
  env?: string[];
  doc?: string;
}

export interface ModelMeta {
  type?: string;
  name?: string;
  /**
   * models.dev 的 `canonical_model_id`：同一底层模型在不同中转商目录里的共同身份。
   * 同名条目只有共享它时才允许取「共识能力」；否则只能当歧义处理。
   */
  canonicalModelId?: string;
  inputModalities?: string[];
  outputModalities?: string[];
  /** 原始声明用于 UI；运行时 context/output 保留既有兜底。 */
  declaredContext?: number;
  declaredOutput?: number;
  declaredReasoning?: boolean;
  declaredToolCall?: boolean;
  structuredOutput?: boolean;
  lastUpdated?: string;
  context: number;
  output: number;
  vision: boolean;
  reasoning: boolean;
  toolCall: boolean;
  /**
   * 模型声明的思考控制方式（解析自 models.dev 的 `reasoning_options`，逐 provider）。
   * `null` = 这个模型不思考；`undefined` = **元数据没说**（不等于不支持，只代表不知道）。
   */
  thinking?: ThinkingControl | null;
}

/** undefined = 跟随目录；false / [] = 用户明确关闭，不得被目录覆盖。 */
export interface ModelOverrides {
  modelType?: string;
  /** 用户确认的目录供应商；仅影响能力匹配，不改变请求模型 ID 或连接。 */
  metadataCatalogId?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoningEffort?: string;
  inputCapabilities?: string[];
  outputCapabilities?: string[];
  toolCalling?: boolean;
  /** Server image preparation policy for this exact model. Not a billing formula. */
  imageInput?: { quality?: 'high' | 'original'; maxEdge?: number; maxPixels?: number; maxBytes?: number };
}

export const MODEL_OVERRIDE_FIELDS = ['modelType', 'metadataCatalogId', 'contextWindow', 'maxOutputTokens', 'reasoningEffort', 'inputCapabilities', 'outputCapabilities', 'toolCalling', 'imageInput'] as const;

export function hasModelOverrides(value?: ModelOverrides): boolean {
  return !!value && MODEL_OVERRIDE_FIELDS.some((field) => value[field] !== undefined);
}

/**
 * 模型自己声明的「思考怎么控制」。
 *
 * 这是目录能力，不是协议参数名；reasoning.ts 结合实际连接与厂商文档决定线格式。
 */
export interface ThinkingControl {
  /** An explicit none effort is distinct from a vendor-specific toggle. */
  canDisable?: boolean;
  /** 支持用 `enable_thinking` 开关思考 */
  toggle: boolean;
  /** 声明的 `reasoning_effort` 档位（已剔除 none：「不思考」是开关的事） */
  effort?: string[];
  /** 声明的 `thinking_budget` 合法区间；min/max 缺失表示「这一头不知道」 */
  budget?: { min?: number; max?: number };
}

interface MetaCache {
  version: number;
  complete?: boolean;
  updatedAt: number;
  catalogs?: Record<string, number>;
  providers?: Record<string, ModelProviderMeta>;
  /** 键 = `${catalogId}\0${modelId}` */
  models: Record<string, ModelMeta>;
}

/** models.dev 的 reasoning_options 里我们认得的三种旋钮 */
interface ReasoningOption {
  type?: string;
  /** effort 型：合法档位（注意有 provider 会塞 null / 'none' 表示「不思考」） */
  values?: unknown;
  /** budget_tokens 型：合法区间 */
  min?: number;
  max?: number;
}

/** models.dev 条目（只取需要的字段） */
interface ModelsDevEntry {
  type?: string;
  name?: string;
  last_updated?: string;
  structured_output?: boolean;
  /** 同名同源模型在各中转商目录里的共同身份；用来判定「共识能力」是否可信。 */
  canonical_model_id?: string;
  limit?: { context?: number; output?: number };
  modalities?: { input?: string[]; output?: string[] };
  /** Current API responses expose these at the top level; accept the nested form too. */
  input?: string[];
  output?: string[];
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean | { supported?: boolean; effort?: unknown; options?: ReasoningOption[] };
  reasoning_options?: ReasoningOption[];
  tool_call?: boolean;
  capabilities?: {
    input?: string[];
    output?: string[];
    tools?: boolean;
    tool_call?: boolean;
    reasoning?: boolean | { supported?: boolean; effort?: unknown; options?: ReasoningOption[] };
    reasoning_options?: ReasoningOption[];
    structured_output?: boolean;
  };
}

interface ModelsDevProvider {
  name?: string;
  api?: string;
  base_url?: string;
  baseUrl?: string;
  npm?: string;
  env?: unknown;
  doc?: string;
  models?: Record<string, ModelsDevEntry>;
}

/** 缓存键。分隔符用 `\0`：模型 id 里不可能出现 NUL，撞键因此不可能发生 */
export function metaKey(catalogId: string, modelId: string): string {
  return `${catalogId}\0${modelId}`;
}

/**
 * 认识的 effort 档位名（由弱到强）。**白名单而不是原样透传**：
 * 声明里出现没见过的名字时宁可不发，也不能把未知字符串塞进请求体。
 */
const EFFORT_LANES: readonly string[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * 把 `reasoning_options` 翻成 ThinkingControl。
 *
 * 三种声明形状（实测 models.dev 全库就这三类，外加 `[]` 与字段缺失）：
 * - `{type:'toggle'}` —— 只有开关，没有深度旋钮
 * - `{type:'effort', values:[...]}` —— 档位型，档位名逐模型不同（GLM-5.2 只有 high/max）
 * - `{type:'budget_tokens', min, max}` —— 预算型
 *
 * `[]` / 字段缺失但 `reasoning: true`：知道它会思考，却没说旋钮怎么调 →
   * 不替它编开关或深度档位。
 */
function reasoningSupported(m: ModelsDevEntry): boolean {
  const value = m.reasoning ?? m.capabilities?.reasoning;
  return typeof value === 'boolean' ? value : value?.supported === true;
}

function reasoningOptionsOf(m: ModelsDevEntry): ReasoningOption[] {
  if (Array.isArray(m.reasoning_options)) return m.reasoning_options;
  if (Array.isArray(m.capabilities?.reasoning_options)) return m.capabilities.reasoning_options;
  const reasoning = m.reasoning ?? m.capabilities?.reasoning;
  if (reasoning && typeof reasoning === 'object') {
    if (Array.isArray(reasoning.options)) return reasoning.options;
    if (reasoning.effort !== undefined) return [{ type: 'effort', values: reasoning.effort }];
  }
  return [];
}

function defaultModalities(type?: string): { input: string[]; output: string[] } {
  switch (type) {
    case 'image': return { input: ['text'], output: ['image'] };
    case 'video': return { input: ['text'], output: ['video'] };
    case 'audio': return { input: ['audio'], output: ['text'] };
    case 'embedding': return { input: ['text'], output: ['embedding'] };
    default: return { input: ['text'], output: ['text'] };
  }
}

/**
 * 目录把普通对话模型写成 `base` / `chat` / `language` 这类「不是特殊类型」的标签。
 * 原样保留会让 `suggestedModelSlots` 认为它不能用于聊天，整批添加只能逐个手配。
 * 这里只归一不相关标签；`decision` / `embedding` 等真实类型照旧保留。
 */
const GENERIC_MODEL_TYPES = new Set(['base', 'chat', 'language', 'text', 'llm']);
export function modelTypeOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && !GENERIC_MODEL_TYPES.has(value.trim().toLowerCase())
    ? value.trim() : undefined;
}

function parseThinking(m: ModelsDevEntry): ThinkingControl | null {
  if (!reasoningSupported(m)) return null;
  const options = reasoningOptionsOf(m);
  const control: ThinkingControl = { toggle: false };
  for (const option of options) {
    if (option?.type === 'toggle') {
      control.toggle = true;
    } else if (option?.type === 'effort') {
      if (Array.isArray(option.values) && option.values.includes('none')) control.canDisable = true;
      const values = (Array.isArray(option.values) ? option.values : [])
        .filter((v): v is string => typeof v === 'string' && v !== 'none')
        .filter((v) => EFFORT_LANES.includes(v));
      if (values.length > 0) control.effort = [...new Set(values)];
    } else if (option?.type === 'budget_tokens') {
      const min = typeof option.min === 'number' ? option.min : undefined;
      const max = typeof option.max === 'number' ? option.max : undefined;
      if (min != null || max != null) control.budget = { min, max };
    }
  }
  return control;
}

export interface ModelMetaStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
let storage: ModelMetaStorage | undefined;
export function configureModelMetaStorage(adapter: ModelMetaStorage): void {
  storage = adapter;
  mem = undefined;
}
let mem: MetaCache | null | undefined;

function load(): MetaCache | null {
  if (mem !== undefined) return mem;
  try {
    const raw = storage?.getItem(CACHE_KEY);
    const parsed = raw ? (JSON.parse(raw) as MetaCache) : null;
    // 版本对不上就当没有：宁可回退到「元数据缺失」，也不能拿旧结构猜字段
    mem = parsed?.version === MODEL_META_CACHE_VERSION ? parsed : null;
  } catch {
    mem = null;
  }
  return mem;
}

export interface ModelMetaMatch {
  /**
   * `exact` = 当前连接 / 官方目录的精确条目；`consensus` = 多个同名条目属于同一底层
   * 模型（相同 `canonical_model_id`），按共识取值；`ambiguous` = 同名但无法确认同源，
   * 不借任意一家的能力；`none` = 目录未收录。
   */
  status: 'exact' | 'consensus' | 'ambiguous' | 'none';
  candidates: { catalogId: string; modelId: string; meta: ModelMeta }[];
  /** 仅 `consensus` 时存在：同名同源条目的保守共识，不覆盖用户配置。 */
  consensus?: ModelMeta;
}

let indexedModels: MetaCache['models'] | undefined;
let byModelId = new Map<string, ModelMetaMatch['candidates']>();
let byNormalizedModelId = new Map<string, ModelMetaMatch['candidates']>();
/**
 * 分隔符无关的索引：`deepseek-v4.1-flash-1017` 与 `deepseek-v4-1-flash-1017` 是同一条目。
 * 中转商的 `/models` 常用点号，models.dev 常用连字符，只按字面 id 查会「同一个模型找不到」。
 * 命中后仍要过 canonical 共识校验，所以不会把两个真的不同的模型混在一起。
 */
let byAliasModelId = new Map<string, ModelMetaMatch['candidates']>();
const aliasOf = (id: string) => id.toLowerCase().replace(/[._]/g, '-');

/** 只认已知模型家族及其官方命名空间，不删除版本、日期或服务商自定义后缀。 */
const OFFICIAL_MODEL_FAMILIES = [
  { model: /^(?:gpt-|chatgpt-|o\d+(?:-|$)|whisper-|text-embedding-|tts-|dall-e-|sora-)/, catalogs: ['openai'], namespaces: ['openai'] },
  { model: /^claude-/, catalogs: ['anthropic'], namespaces: ['anthropic'] },
  { model: /^(?:gemini-|gemma(?:-|\d))/, catalogs: ['google'], namespaces: ['google', 'models'] },
  { model: /^deepseek(?:-|$)/, catalogs: ['deepseek'], namespaces: ['deepseek', 'deepseek-ai'] },
  { model: /^(?:qwen(?:[\d.-]|$)|qwq-|qvq-)/, catalogs: ['alibaba', 'alibaba-cn'], namespaces: ['qwen', 'alibaba'] },
  { model: /^(?:kimi-|moonshot-)/, catalogs: ['moonshotai', 'moonshotai-cn'], namespaces: ['moonshotai', 'moonshot'] },
  { model: /^(?:glm-|chatglm-)/, catalogs: ['zhipuai', 'zai'], namespaces: ['z-ai', 'zai', 'zhipuai', 'thudm'] },
  { model: /^(?:minimax-|abab)/, catalogs: ['minimax', 'minimax-cn'], namespaces: ['minimax', 'minimaxai'] },
  { model: /^grok-/, catalogs: ['xai'], namespaces: ['xai', 'x-ai'] },
  { model: /^(?:mistral|ministral|magistral|codestral|devstral|pixtral|voxtral|mathstral|mixtral|open-mistral|open-mixtral)(?:-|$)/, catalogs: ['mistral'], namespaces: ['mistral', 'mistralai'] },
  { model: /^(?:command(?:-|$)|embed-|rerank-)/, catalogs: ['cohere'], namespaces: ['cohere'] },
  { model: /^(?:step-|stepaudio-)/, catalogs: ['stepfun'], namespaces: ['stepfun', 'stepfun-ai'] },
] as const;

function officialModelCandidate(modelId: string): ModelMetaMatch['candidates'][number] | undefined {
  const normalized = modelId.toLowerCase();
  const slash = normalized.indexOf('/');
  const namespace = slash < 0 ? '' : normalized.slice(0, slash);
  const bareId = slash < 0 ? normalized : normalized.slice(slash + 1);
  for (const family of OFFICIAL_MODEL_FAMILIES) {
    if (!family.model.test(bareId) || (namespace && !family.namespaces.some((value) => value === namespace))) continue;
    // Claude 的部分兼容接口用 4.6，官方目录用 4-6；仅归一化这一已知版本写法。
    const officialId = family.catalogs[0] === 'anthropic' ? bareId.replace(/(\d)\.(?=\d)/g, '$1-') : bareId;
    const candidates = byNormalizedModelId.get(officialId) ?? [];
    for (const catalog of family.catalogs) {
      const candidate = candidates.find((entry) => entry.catalogId === catalog);
      if (candidate) return candidate;
    }
  }
}

/** 当前连接的精确声明优先，其次官方家族匹配，最后是同名条目共识，再不行才算歧义。 */
export function matchModelMeta(catalogId: string, modelId: string): ModelMetaMatch {
  const models = load()?.models;
  if (models !== indexedModels) {
    indexedModels = models;
    byModelId = new Map();
    byNormalizedModelId = new Map();
    byAliasModelId = new Map();
    for (const [key, meta] of Object.entries(models ?? {})) {
      const [catalog, id] = key.split('\0');
      if (!id) continue;
      const entries = byModelId.get(id) ?? [];
      entries.push({ catalogId: catalog, modelId: id, meta });
      byModelId.set(id, entries);
      const normalized = id.toLowerCase();
      const normalizedEntries = byNormalizedModelId.get(normalized) ?? [];
      normalizedEntries.push({ catalogId: catalog, modelId: id, meta });
      byNormalizedModelId.set(normalized, normalizedEntries);
      const alias = aliasOf(id);
      const aliasEntries = byAliasModelId.get(alias) ?? [];
      aliasEntries.push({ catalogId: catalog, modelId: id, meta });
      byAliasModelId.set(alias, aliasEntries);
    }
  }
  const scoped = catalogId ? models?.[metaKey(catalogId, modelId)] : undefined;
  if (scoped) return { status: 'exact', candidates: [{ catalogId, modelId, meta: scoped }] };
  const official = officialModelCandidate(modelId);
  if (official) return { status: 'exact', candidates: [official] };
  const candidates = byModelId.get(modelId) ?? [];
  if (candidates.length === 1) return { status: 'exact', candidates };
  const consensus = candidates.length > 1 ? consensusMeta(candidates) : undefined;
  if (consensus) return { status: 'consensus', candidates, consensus };
  if (candidates.length) return { status: 'ambiguous', candidates };
  // 点号/连字符写法差异（`v4.1` vs `v4-1`）：只有全目录唯一或同源共识时才采用，
  // 无法确认同源的一律继续算 none，宁可回到默认值。
  const aliases = byAliasModelId.get(aliasOf(modelId)) ?? [];
  if (aliases.length === 1) return { status: 'exact', candidates: aliases };
  const aliasConsensus = aliases.length > 1 ? consensusMeta(aliases) : undefined;
  return aliasConsensus
    ? { status: 'consensus', candidates: aliases, consensus: aliasConsensus }
    : { status: 'none', candidates: [] };
}

/** 最保守的声明值：任一目录没声明就跳过；全部没声明返回 undefined。 */
function least(values: (number | undefined)[]): number | undefined {
  const known = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  return known.length ? Math.min(...known) : undefined;
}

/** 多数票：并列或没有声明时按保守方向取 false。 */
function majorityValue(values: (boolean | undefined)[]): boolean | undefined {
  const known = values.filter((v): v is boolean => typeof v === 'boolean');
  return known.length ? known.filter(Boolean).length * 2 > known.length : undefined;
}

/**
 * 逐个模态取共识。
 *
 * 声明相同模态的目录比例达到门槛才保留。输入与输出用不同门槛，因为两种误判的代价不对称：
 * - 输入：漏判视觉会让图片被当成文本送进纯聊天模型（正是本次要修的表现），所以两家里
 *   一家声明就保留（`>= 半数`）；只有少数一两家声明的外挂能力仍会被剔除。
 * - 输出：错误地声明能出图/视频会让界面提供不存在的功能，所以必须严格多数（`> 半数`）。
 */
function consensusModalities(lists: (string[] | undefined)[], floor: 'half' | 'majority'): string[] | undefined {
  const known = lists.filter((v): v is string[] => Array.isArray(v));
  if (!known.length) return undefined;
  const keep = ([...new Set(known.flat())]).filter((value) => {
    const count = known.filter((list) => list.includes(value)).length;
    return floor === 'half' ? count * 2 >= known.length : count * 2 > known.length;
  });
  return keep.length ? keep : [...known[0]];
}

/** 思考旋钮取交集：任何一家不接受的档位都不能发出去。 */
function consensusThinking(metas: ModelMeta[]): ThinkingControl | null | undefined {
  const controls = metas.map((meta) => meta.thinking);
  if (controls.every((control) => control === null)) return null;
  // 有供应商不支持思考或没有声明时，不能把别家的调节参数当成共识。
  if (!controls.every((control) => control != null)) return undefined;
  const effortLists = controls.filter((control) => control.effort?.length).map((control) => control.effort as string[]);
  const effort = effortLists.length ? effortLists.reduce((left, right) => left.filter((value) => right.includes(value))) : undefined;
  const mins = controls.map((control) => control.budget?.min).filter((v): v is number => typeof v === 'number');
  const maxes = controls.map((control) => control.budget?.max).filter((v): v is number => typeof v === 'number');
  const budget = mins.length || maxes.length
    ? { ...(mins.length ? { min: Math.max(...mins) } : {}), ...(maxes.length ? { max: Math.min(...maxes) } : {}) }
    : undefined;
  return {
    ...(controls.some((control) => control.canDisable === true) && controls.every((control) => control.canDisable !== false) ? { canDisable: true } : {}),
    toggle: controls.every((control) => control.toggle === true),
    ...(effort?.length ? { effort } : {}),
    ...(budget ? { budget } : {}),
  };
}

/**
 * 同名条目的共识能力。
 *
 * 只在**所有条目共享同一个 `canonical_model_id`** 时才成立：那说明它们是同一个底层模型，
 * 不同中转商只是各自声明了能提供的范围。此时：
 * - 能力（视觉/推理/工具/模态）按多数票 —— 单家漏写不代表模型没有；
 * - 窗口与输出上限取**最保守的声明值** —— 越过任何一家的硬上限都会直接 400，
 *   少给只是浪费一点能力，用户仍可在模型设置里显式调大。
 *
 * 拿不到共同身份就返回 undefined，继续按歧义处理：宁可回到默认值，也不借别家同名模型的能力。
 */
function consensusMeta(candidates: ModelMetaMatch['candidates']): ModelMeta | undefined {
  const canonical = candidates[0].meta.canonicalModelId;
  if (!canonical || candidates.some(({ meta }) => meta.canonicalModelId !== canonical)) return undefined;
  const metas = candidates.map((candidate) => candidate.meta);
  const declaredContext = least(metas.map((meta) => meta.declaredContext));
  const declaredOutput = least(metas.map((meta) => meta.declaredOutput));
  const inputModalities = consensusModalities(metas.map((meta) => meta.inputModalities), 'half') ?? ['text'];
  const outputModalities = consensusModalities(metas.map((meta) => meta.outputModalities), 'majority') ?? ['text'];
  const reasoning = majorityValue(metas.map((meta) => meta.declaredReasoning ?? meta.reasoning));
  const toolCall = majorityValue(metas.map((meta) => meta.declaredToolCall ?? meta.toolCall));
  const structuredOutput = majorityValue(metas.map((meta) => meta.structuredOutput));
  const thinking = consensusThinking(metas);
  return {
    type: metas.map((meta) => meta.type).find((type) => type !== undefined),
    name: metas.map((meta) => meta.name).find((name) => name !== undefined),
    canonicalModelId: canonical,
    inputModalities,
    outputModalities,
    declaredContext,
    declaredOutput,
    ...(reasoning === undefined ? {} : { declaredReasoning: reasoning }),
    ...(toolCall === undefined ? {} : { declaredToolCall: toolCall }),
    ...(structuredOutput === undefined ? {} : { structuredOutput }),
    context: declaredContext ?? DEFAULT_CONTEXT_TOKENS,
    output: declaredOutput ?? DEFAULT_OUTPUT_TOKENS,
    vision: inputModalities.includes('image'),
    reasoning: reasoning === true,
    toolCall: toolCall !== false,
    ...(thinking === undefined ? {} : { thinking }),
  };
}

/** 用户字段覆盖目录；未知模型也可直接接入，默认值不冒充目录声明。 */
export function getModelMeta(catalogId: string, modelId: string, overrides?: ModelOverrides): ModelMeta | null {
  if (!modelId) return null;
  const match = matchModelMeta(overrides?.metadataCatalogId ?? catalogId, modelId);
  const catalog = match.status === 'exact' ? match.candidates[0].meta : match.status === 'consensus' ? match.consensus : null;
  if (!hasModelOverrides(overrides)) return catalog ?? parseModelMeta({});
  const meta = { ...(catalog ?? parseModelMeta({})) };
  if (overrides?.modelType !== undefined) meta.type = overrides.modelType;
  if (overrides?.inputCapabilities !== undefined) {
    meta.inputModalities = [...overrides.inputCapabilities];
    meta.vision = meta.inputModalities.includes('image');
  }
  if (overrides?.outputCapabilities !== undefined) meta.outputModalities = [...overrides.outputCapabilities];
  if (overrides?.contextWindow !== undefined) meta.context = meta.declaredContext = overrides.contextWindow;
  if (overrides?.maxOutputTokens !== undefined) meta.output = meta.declaredOutput = overrides.maxOutputTokens;
  if (overrides?.toolCalling !== undefined) meta.toolCall = meta.declaredToolCall = overrides.toolCalling;
  if (overrides?.reasoningEffort !== undefined) {
    const lanes = overrides.reasoningEffort.split(',').map((v) => v.trim()).filter((v) => EFFORT_LANES.includes(v));
    meta.reasoning = meta.declaredReasoning = lanes.length > 0;
    meta.thinking = lanes.length ? { toggle: false, effort: [...new Set(lanes)] } : null;
  }
  return meta;
}

type MetaListener = () => void;
const listeners = new Set<MetaListener>();

/**
 * 订阅「元数据换了一份」。
 *
 * 缓存是模块级变量，刷新回来**不会**触发 React 重渲染 —— 于是所有由元数据决定的
 * 判断（能不能思考、有没有深度档位、上下文窗口多大）会一直停在刷新前的旧值上，
 * 表现是「刷新成功了但控件没出现」。这个订阅就是补上这条通知。
 */
export function subscribeModelMeta(fn: MetaListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function modelMetaInfo(): { updatedAt: number; count: number } | null {
  const c = load();
  return c ? { updatedAt: c.updatedAt, count: Object.keys(c.models).length } : null;
}

/** 当前 models.dev 供应商目录的快照；返回新数组，调用方不能改缓存。 */
export function modelProviderMeta(id: string): ModelProviderMeta | null {
  const provider = load()?.providers?.[id];
  return provider ? { ...provider, env: provider.env ? [...provider.env] : undefined } : null;
}

export function modelProvidersMeta(): ModelProviderMeta[] {
  return Object.values(load()?.providers ?? {}).map((provider) => ({
    ...provider,
    env: provider.env ? [...provider.env] : undefined,
  }));
}

/** Provider-scoped catalog suggestions, not a claim that an account can call them. */
export function catalogModels(catalogId: string): { id: string; name?: string }[] {
  if (!catalogId) return [];
  const prefix = `${catalogId}\0`;
  return Object.entries(load()?.models ?? {}).flatMap(([key, meta]) =>
    key.startsWith(prefix) ? [{ id: key.slice(prefix.length), name: meta.name }] : []);
}

export function isModelMetaStale(_catalogs?: readonly string[]): boolean {
  const c = load();
  if (!c?.complete) return true;
  return Date.now() - c.updatedAt > TTL_MS;
}

export function catalogMetaUpdatedAt(catalogId: string): number | null {
  return load()?.catalogs?.[catalogId] ?? null;
}

const finiteNumber = (n: unknown): number | undefined =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
const modalities = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? [...new Set(value.filter((m): m is string => typeof m === 'string'))] : undefined;

export function parseModelMeta(m: ModelsDevEntry): ModelMeta {
  const typeDefaults = defaultModalities(m.type);
  const context = finiteNumber(m.limit?.context ?? m.contextWindow);
  const output = finiteNumber(m.limit?.output ?? m.maxTokens);
  const input = modalities(m.modalities?.input ?? m.input ?? m.capabilities?.input) ?? typeDefaults.input;
  const outputModalities = modalities(m.modalities?.output ?? m.output ?? m.capabilities?.output) ?? typeDefaults.output;
  const reasoning = reasoningSupported(m);
  const toolCall = typeof m.tool_call === 'boolean' ? m.tool_call
    : typeof m.capabilities?.tool_call === 'boolean' ? m.capabilities.tool_call
      : typeof m.capabilities?.tools === 'boolean' ? m.capabilities.tools : undefined;
  const structuredOutput = typeof m.structured_output === 'boolean' ? m.structured_output : m.capabilities?.structured_output;
  const canonicalModelId = typeof m.canonical_model_id === 'string' && m.canonical_model_id.trim()
    ? m.canonical_model_id.trim() : undefined;
  return {
    type: modelTypeOf(m.type),
    name: typeof m.name === 'string' ? m.name : undefined,
    ...(canonicalModelId ? { canonicalModelId } : {}),
    inputModalities: input,
    outputModalities: outputModalities ?? ['text'],
    declaredContext: context,
    declaredOutput: output,
    declaredReasoning: reasoningSupported(m) || typeof m.reasoning === 'boolean' || m.capabilities?.reasoning !== undefined ? reasoning : undefined,
    declaredToolCall: toolCall,
    structuredOutput,
    lastUpdated: typeof m.last_updated === 'string' ? m.last_updated : undefined,
    context: context || DEFAULT_CONTEXT_TOKENS,
    output: output ?? DEFAULT_OUTPUT_TOKENS,
    vision: !!input?.includes('image'),
    reasoning,
    toolCall: toolCall !== false,
    thinking: parseThinking(m),
  };
}

/** 全目录仅缓存能力投影；供应商 key 是可选匹配提示，不限制下载范围。 */
let inFlight: Promise<{ count: number }> | undefined;

export function refreshModelMeta(_catalogs?: readonly string[]): Promise<{ count: number }> {
  if (inFlight) return inFlight;
  inFlight = fetchModelMeta().finally(() => { inFlight = undefined; });
  return inFlight;
}

async function fetchModelMeta(): Promise<{ count: number }> {
  const res = await fetch(API_URL, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`models.dev HTTP ${res.status}`);
  const json = (await res.json()) as Record<string, ModelsDevProvider>;

  const models: Record<string, ModelMeta> = {};
  const providers: Record<string, ModelProviderMeta> = {};
  const refreshed: string[] = [];
  for (const [catalog, provider] of Object.entries(json ?? {})) {
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) continue;
    const env = Array.isArray(provider.env)
      ? [...new Set(provider.env.filter((value): value is string => typeof value === 'string' && value.trim().length > 0))]
      : undefined;
    const rawBaseUrl = typeof provider.api === 'string' ? provider.api
      : typeof provider.base_url === 'string' ? provider.base_url
        : typeof provider.baseUrl === 'string' ? provider.baseUrl : undefined;
    providers[catalog] = {
      id: catalog,
      name: typeof provider.name === 'string' && provider.name.trim() ? provider.name.trim() : catalog,
      baseUrl: rawBaseUrl?.trim() || undefined,
      npm: typeof provider.npm === 'string' ? provider.npm : undefined,
      env,
      doc: typeof provider.doc === 'string' ? provider.doc : undefined,
    };
    const src = provider?.models;
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    refreshed.push(catalog);
    for (const [id, m] of Object.entries(src)) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
      models[metaKey(catalog, id)] = parseModelMeta(m);
    }
  }
  if (Object.keys(models).length === 0) {
    throw new Error('models.dev 未返回有效模型能力数据');
  }
  const updatedAt = Date.now();
  mem = { version: MODEL_META_CACHE_VERSION, complete: true, updatedAt, models, providers,
    catalogs: Object.fromEntries(refreshed.map((id) => [id, updatedAt])) };
  try {
    storage?.setItem(CACHE_KEY, JSON.stringify(mem));
  } catch {
    // 配额满等场景：内存缓存仍生效，本次会话可用
  }
  for (const fn of listeners) fn();
  return { count: Object.keys(models).length };
}
