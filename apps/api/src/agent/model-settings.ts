import type { DatabaseStore } from '../storage/database.js';
import type { CloudConfig } from '@wangke/contracts/cloud';
import { DEFAULT_CONTEXT_TOKENS, DEFAULT_OUTPUT_TOKENS, getModelMeta } from '@wangke/study-core/model/meta';
import type { ModelTarget } from '@wangke/study-core/model/types';

const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 1_000_000_000;
/** The same account preferences used by the main model picker/editor. No second Bot window. */
export function modelSettings(store: DatabaseStore, owner: string, config?: CloudConfig, ref: CloudConfig['llmModel'] & Partial<Pick<ModelTarget, 'catalogId' | 'capabilities'>> | undefined = config?.llmModel) {
  const preference = (id: string) => {
    const row = store.db.prepare("SELECT value FROM cloud_records WHERE owner_id=? AND table_name='preferences' AND record_key=?").get(owner, JSON.stringify(id)) as { value: string | null } | undefined;
    if (!row?.value) return undefined;
    try { return JSON.parse(row.value)?.value; } catch { return undefined; }
  };
  const models = preference('savedModels');
  const saved = Array.isArray(models) ? models.find(m => m?.providerId === ref?.providerId && m?.model === ref?.model) : undefined;
  const main = ref?.providerId === config?.llmModel.providerId && ref?.model === config?.llmModel.model;
  const configured = main ? preference('contextWindow') : undefined;
  const meta = getModelMeta(ref?.catalogId ?? '', ref?.model ?? '', { ...ref?.capabilities, ...saved });
  const knownContext = positive(meta?.declaredContext) ? meta.declaredContext : undefined;
  const knownOutput = positive(meta?.declaredOutput) ? meta.declaredOutput : undefined;
  const contextSource = positive(saved?.contextWindow) || positive(ref?.capabilities?.contextWindow) || positive(configured) ? 'configured' : knownContext ? 'model' : 'fallback';
  const outputSource = positive(saved?.maxOutputTokens) || positive(ref?.capabilities?.maxOutputTokens) ? 'configured' : knownOutput ? 'model' : 'fallback';
  const contextTokens = positive(saved?.contextWindow) ? saved.contextWindow : positive(ref?.capabilities?.contextWindow) ? ref.capabilities.contextWindow : positive(configured) ? configured : knownContext ?? DEFAULT_CONTEXT_TOKENS;
  // 未知上限是政策回退，不是硬上限：给到一项足以写完长回答/大页面的额度，
  // 再由调用方的剩余上下文估算收紧。已知声明（目录或接口）永远优先。
  const outputTokens = Math.min(knownOutput ?? DEFAULT_OUTPUT_TOKENS, Math.max(1, contextTokens - 1024));
  return { contextTokens, outputTokens, contextSource, outputSource, ...(knownOutput ? { knownOutputTokens: knownOutput } : {}), model: ref?.model ?? '' };
}
