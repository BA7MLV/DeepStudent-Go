import assert from 'node:assert/strict';
import { catalogModels, modelProviderMeta, parseModelMeta, refreshModelMeta, getModelMeta, isModelMetaStale, matchModelMeta } from '../apps/web/src/api/modelMeta.ts';
import { parseDiscoveredModel } from '../apps/web/src/api/modelDiscoveryData.ts';
import { readModelList, writeModelList, __resetModelListCacheForTest } from '../apps/web/src/api/modelListCache.ts';
import { modelKind, capabilityLabel } from '../apps/web/src/api/modelPresentation.ts';
import { getProviderPresets } from '../apps/web/src/store/providerPresets.ts';

const storage = new Map();
globalThis.localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
const entry = (input, output = ['text']) => ({ modalities: { input, output } });
assert.equal(modelKind(parseModelMeta(entry(['text']))), 'llm');
assert.equal(modelKind(parseModelMeta(entry(['text', 'image']))), 'vlm');
assert.equal(modelKind(parseModelMeta(entry(['video']))), 'vlm');
assert.equal(modelKind(parseModelMeta(entry(['text', 'image'], ['image']))), 'image');
assert.equal(modelKind(parseModelMeta(entry(['text'], ['video']))), 'video');
assert.equal(modelKind(parseModelMeta(entry(['audio']))), 'audio');
assert.equal(modelKind(parseModelMeta({ name: 'gpt-vision-vl-llm' })), 'llm', 'unknown defaults to text without guessing vision from names');
assert.equal(modelKind(null), 'unknown');
assert.equal(capabilityLabel(parseModelMeta({}).declaredToolCall), '未提供');
assert.equal(capabilityLabel(parseModelMeta({ tool_call: false }).declaredToolCall), '不支持');
const zero = parseModelMeta({ limit: { context: 0, output: 0 } });
assert.equal(zero.declaredContext, 0);
assert.equal('cost' in zero, false, 'catalog is capabilities only');
assert.equal(parseModelMeta({}).toolCall, true, 'unknown model enables tools by default');
assert.equal(parseModelMeta({ tool_call: false }).toolCall, false, 'explicit false wins');
assert.equal(parseModelMeta({}).declaredContext, undefined);
assert.equal(parseModelMeta({ limit: { context: -1, output: NaN } }).declaredContext, undefined);

globalThis.fetch = async () => new Response(JSON.stringify({
  first: { name: 'First provider', api: 'https://first.example/v1', npm: '@ai-sdk/openai-compatible', models: { same: entry(['text']), noContext: entry(['audio']), free: { ...entry(['text']), cost: { input: 0 } } } },
  second: { models: { same: entry(['text', 'image']) } },
  google: { name: 'Google', api: 'https://generativelanguage.googleapis.com/v1beta', npm: '@ai-sdk/google', models: {} },
  bedrock: { api: 'https://bedrock.example', npm: '@ai-sdk/amazon-bedrock', models: {} },
}));
await refreshModelMeta();
assert.deepEqual(modelProviderMeta('first'), {
  id: 'first', name: 'First provider', baseUrl: 'https://first.example/v1', npm: '@ai-sdk/openai-compatible', env: undefined, doc: undefined,
}, 'provider metadata comes from models.dev');
assert.equal(getProviderPresets().find((preset) => preset.id === 'first')?.baseUrl, 'https://first.example/v1', 'provider presets use the live models.dev provider catalog');
assert.equal(getProviderPresets().find((preset) => preset.id === 'google')?.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai', 'native Google catalog uses its supported OpenAI-compatible endpoint');
assert.equal(getProviderPresets().some((preset) => preset.id === 'bedrock'), false, 'native protocols are not advertised as Chat Completions');
assert.deepEqual(catalogModels('first').map(m => m.id), ['same', 'noContext', 'free']);
assert.deepEqual(catalogModels('second').map(m => m.id), ['same'], 'catalog suggestions stay provider-scoped');
assert.deepEqual(catalogModels(''), [], 'custom endpoints do not inherit arbitrary catalog model lists');
const suggestions = catalogModels('first'); suggestions[0].id = 'changed';
assert.equal(catalogModels('first')[0].id, 'same', 'suggestion edits cannot corrupt metadata');
assert.equal(modelKind(getModelMeta('first', 'noContext')), 'audio', 'models without context remain discoverable');
assert.equal(isModelMetaStale(['first']), false);
assert.equal(isModelMetaStale(['second']), false, 'the full capability catalog is fetched without provider registration');
await refreshModelMeta(['second']);
assert.equal(modelKind(getModelMeta('first', 'same')), 'llm', 'refresh another catalog retains the first');
assert.equal(modelKind(getModelMeta('second', 'same')), 'vlm', 'same ID is scoped to provider');
assert.equal(matchModelMeta('', 'same').status, 'ambiguous');
assert.equal(getModelMeta('', 'same').vision, false, 'ambiguous matches do not auto-apply');
assert.equal(getModelMeta('other', 'same').declaredToolCall, undefined);
assert.equal(getModelMeta('', 'noContext').inputModalities[0], 'audio', 'globally unique exact IDs need no catalog key');
assert.equal(getModelMeta('custom-gateway', 'noContext').inputModalities[0], 'audio');
assert.equal(getModelMeta('', 'same', { metadataCatalogId: 'second' }).vision, true, 'user can confirm a per-model metadata source');
assert.equal(getModelMeta('', 'same-production').declaredContext, undefined, 'no fuzzy automatic matches');
assert.deepEqual(getModelMeta('', 'unknown').inputModalities, ['text']);
assert.equal(getModelMeta('', 'unknown').toolCall, true);
assert.equal(getModelMeta('', 'unknown', { toolCalling: false }).toolCall, false);
assert.deepEqual(getModelMeta('', 'unknown', { inputCapabilities: [] }).inputModalities, []);
assert.equal(getModelMeta('', 'unknown').output, 16384, 'unknown models get the policy ceiling, not the old 8k pin');
assert.equal(JSON.parse(storage.get('wangke-model-meta')).models['first\0free'].cost, undefined, 'pricing is not cached');

// 同名同源：只有共享 canonical_model_id 才允许取共识；否则继续按歧义处理。
globalThis.fetch = async () => new Response(JSON.stringify({
  cheap: { models: {
    homonym: { modalities: { input: ['text', 'image'], output: ['text'] }, limit: { context: 1000000, output: 384000 }, canonical_model_id: 'vendor/model', reasoning: true, tool_call: true },
    // 两家同源里只有它漏写视觉；多数票应把 image 保留。
    homonymNoVision: { modalities: { input: ['text'], output: ['text'] }, limit: { context: 1048576, output: 128000 }, canonical_model_id: 'vendor/other', tool_call: true },
    // 无 canonical 的同名条目：不得借别家能力。
    unlinked: { modalities: { input: ['text'], output: ['text'] }, limit: { context: 32000, output: 4096 } },
  } },
  dear: { models: {
    homonym: { modalities: { input: ['text', 'image'], output: ['text'] }, limit: { context: 1048576, output: 128000 }, canonical_model_id: 'vendor/model', reasoning: true, tool_call: true },
    homonymNoVision: { modalities: { input: ['text', 'image'], output: ['text'] }, limit: { context: 1000000, output: 393216 }, canonical_model_id: 'vendor/other', tool_call: true },
    unlinked: { modalities: { input: ['text', 'image'], output: ['text'] }, limit: { context: 64000, output: 8000 } },
  } },
  unrelated: { models: {
    homonym: { modalities: { input: ['text'], output: ['text'] }, limit: { context: 32000, output: 4096 } },
  } },
}));
await refreshModelMeta();
const consensus = matchModelMeta('', 'homonymNoVision');
assert.equal(consensus.status, 'consensus', 'same canonical id is not ambiguous');
assert.equal(consensus.candidates.length, 2);
assert.equal(consensus.consensus.declaredContext, 1000000, 'consensus keeps the smallest declared window');
assert.equal(consensus.consensus.declaredOutput, 128000, 'consensus keeps the smallest declared output ceiling');
assert.equal(getModelMeta('', 'homonymNoVision').vision, true, 'one reseller omitting vision does not erase it');
assert.equal(getModelMeta('', 'homonymNoVision').output, 128000);
assert.equal(matchModelMeta('', 'unlinked').status, 'ambiguous', 'homonyms without a shared canonical id stay ambiguous');
assert.equal(getModelMeta('', 'unlinked').vision, false, 'ambiguous homonyms do not borrow arbitrary capabilities');
assert.equal(matchModelMeta('cheap', 'unlinked').status, 'exact', 'an exact connection entry still wins');
assert.equal(getModelMeta('', 'missing-from-every-catalog').declaredContext, undefined, 'unknown ids stay unknown');
// 一家同源目录 + 一家无 canonical 的同名条目：无法确认同源，仍是歧义。
assert.equal(matchModelMeta('', 'homonym').status, 'ambiguous');
assert.equal(getModelMeta('', 'homonym', { metadataCatalogId: 'cheap' }).output, 384000, 'manual source selection still overrides consensus');

// /models 的三种能力形状都要能读出来（Mistral 系用布尔位 + max_context_length）
const qsl = parseDiscoveredModel({
  id: 'deepseek-v4.1-flash-1017', type: 'base', max_context_length: 1048576,
  capabilities: { vision: true, reasoning: true, function_calling: true },
});
assert.equal(qsl.contextWindow, 1048576);
assert.equal(qsl.maxOutputTokens, undefined, 'a missing output declaration stays missing');
assert.deepEqual(qsl.inputCapabilities, ['text', 'image']);
assert.equal(qsl.toolCalling, true);
assert.equal(qsl.modelType, undefined, 'generic base/chat types do not become a model kind');
assert.equal(parseDiscoveredModel({ id: 'x', capabilities: { vision: true } }).inputCapabilities.join(), 'text,image');
assert.equal(parseDiscoveredModel({ id: 'x', capabilities: { vision: false } }).inputCapabilities.join(), 'text');
assert.equal(parseDiscoveredModel({ id: 'x', max_completion_tokens: 32000 }).maxOutputTokens, 32000);
assert.equal(parseDiscoveredModel({ id: 'x', context_length: 65536 }).contextWindow, 65536);

// 点号/连字符写法差异：中转商 /models 常写 v4.1，models.dev 常写 v4-1。
globalThis.fetch = async () => new Response(JSON.stringify({
  mistral: { models: { 'deepseek-v4-1-flash-1017': { modalities: { input: ['text', 'image'], output: ['text'] }, limit: { context: 1048576, output: 128000 }, reasoning: true, tool_call: true } } },
}));
await refreshModelMeta();
const alias = matchModelMeta('', 'deepseek-v4.1-flash-1017');
assert.equal(alias.status, 'exact', 'dot/dash spellings of one ID resolve to the same catalog entry');
assert.deepEqual(getModelMeta('', 'deepseek-v4.1-flash-1017').inputModalities, ['text', 'image']);
assert.equal(getModelMeta('', 'deepseek-v4.1-flash-1017').context, 1048576);
assert.equal(getModelMeta('', 'deepseek-v4.1-flash-1017').output, 128000);
// 别名只解决分隔符，不做模糊匹配。
assert.equal(matchModelMeta('', 'deepseek-v4.1-flash-1018').status, 'none');

const discovered = parseDiscoveredModel({ id: 'same', context_window: 64000, max_output_tokens: 4096,
  capabilities: { input: ['text', 'image'], output: ['text'], tools: false } });
assert.equal(discovered.contextWindow, 64000);
assert.equal(discovered.toolCalling, false);
const enriched = getModelMeta('first', discovered.id, discovered);
assert.equal(enriched.vision, true, 'provider declarations win over catalog');
assert.equal(enriched.context, 64000);
assert.equal(enriched.toolCall, false);
assert.equal(parseDiscoveredModel(' local-model ').id, 'local-model');
assert.equal(parseDiscoveredModel({ id: 'local', limit: { context: -1 }, capabilities: { tools: 'yes' } }).toolCalling, undefined);
assert.equal(parseDiscoveredModel({ id: 'local', context_window: NaN }).contextWindow, undefined);
assert.equal(parseDiscoveredModel({ id: '' }), null);
writeModelList('test-fingerprint', [discovered.id], [discovered]);
__resetModelListCacheForTest();
assert.deepEqual(readModelList('test-fingerprint').models[0], discovered, 'provider capability snapshot survives cache reload');
globalThis.fetch = async () => new Response('', { status: 503 });
await assert.rejects(refreshModelMeta(['first']), /503/);
assert.equal(modelKind(getModelMeta('first', 'same')), 'llm', 'failure preserves cache');
console.log('PASS: optional metadata, unique/ambiguous matching, source confirmation, default tools, provider declarations, capability cache, explicit false/empty, pricing exclusion and failure retention');
