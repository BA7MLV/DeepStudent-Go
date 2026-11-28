import type { CloudProvider } from '@wangke/contracts/cloud';
import { BudgetBlocked, UsageLedger, type RequestAttribution } from './budget.js';
import { modelUsage, abortable, limitedJson } from './model-client.js';
import { boundedRequest, checkRequestCapacity } from './request-budget.js';
import { usageCollector } from '@wangke/study-core/model/usage';
import { observeModelFetch } from './model-observations.js';
import { prepareModelImages, type ImageTarget } from './image-preparation.js';
import { savedModelOverrides } from './model-preferences.js';
import { assertModelGeneration } from './model-generation.js';

/** Instrument the existing learning/proxy protocol implementation rather than
 * adding a second converter or counting parent and child requests twice. */
export function accountedFetch(ledger: UsageLedger, base: Omit<RequestAttribution, 'provider' | 'model'>, providers: CloudProvider[], fetcher: typeof fetch, native?: { model: string; reserveTokens: number }, imageTarget?: ImageTarget, isCurrent?: () => boolean): typeof fetch {
  let attempt = 0;
  return async (url, init) => {
    assertModelGeneration(isCurrent);
    const endpoint = String(url);
    const modelEndpoint = /\/(chat\/completions|responses|messages)$/.test(new URL(endpoint).pathname) || Boolean(native);
    const provider = providers.find(p => endpoint.startsWith(`${p.baseUrl}/`) && modelEndpoint);
    if (!provider) { if (modelEndpoint && base.run) throw new Error('model_attribution_missing'); return fetcher(url, init); }
    let body = native ? { model: native.model } : typeof init?.body === 'string' ? JSON.parse(init.body) as { model?: string; max_tokens?: number; max_output_tokens?: number } : undefined;
    if (!body || typeof body.model !== 'string') throw new Error('model_attribution_missing');
    const modelId = body.model;
    if (!native) {
      const capabilities = ledger.store ? savedModelOverrides(ledger.store, base.owner, provider.id, body.model) : undefined;
      body = await prepareModelImages(body, imageTarget ?? { protocol: provider.protocol, capabilities }, init?.signal ?? undefined);
      init = { ...init, body: JSON.stringify(body) };
    }
    const model = ledger.model(base.owner, { providerId: provider.id, model: modelId });
    const request = native ? { total: native.reserveTokens, body: undefined } : boundedRequest(body, endpoint, model.outputTokens);
    const attribution = { ...base, provider: provider.id, model: modelId };
    assertModelGeneration(isCurrent);
    if (!base.run && !ledger.taskBudgeted(base.owner, base.task)) return observeModelFetch(ledger.store, base.owner, provider.id, modelId, fetcher, url, init, ledger.observation(attribution, request.total), isCurrent);
    checkRequestCapacity(request.total, Math.min(model.contextTokens, ledger.limits(base.owner, base.run).contextTokens));
    const id = ledger.reserve(attribution, ++attempt, request.total);
    try {
      const pendingResponse = fetcher(url, { ...init, body: native ? init?.body : JSON.stringify(request.body) });
      const response = await (init?.signal ? abortable(pendingResponse, init.signal) : pendingResponse);
      assertModelGeneration(isCurrent);
      ledger.checkAdmission(attribution);
      if (!response.ok) { ledger.settle(id, `http_${response.status}`); return response; }
      if (!response.headers.get('content-type')?.includes('text/event-stream')) {
        let usage;
        try { const pending = limitedJson(response.clone()); usage = modelUsage(await (init?.signal ? abortable(pending, init.signal) : pending)); } catch { /* unknown remains reserved */ }
        assertModelGeneration(isCurrent);
        if (ledger.settle(id, 'completed', usage)) throw new BudgetBlocked('model_usage_exceeded_reservation');
        ledger.checkAdmission(attribution);
        return response;
      }
      let pending = '';
      const usage = usageCollector();
      const observe = (line: string) => {
        if (!line.startsWith('data:')) return;
        try {
          usage.observe(JSON.parse(line.slice(5).trim()));
        } catch { /* [DONE] and vendor events */ }
      };
      const decoder = new TextDecoder();
      const observed = response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          assertModelGeneration(isCurrent);
          ledger.checkAdmission(attribution);
          pending += decoder.decode(chunk, { stream: true });
          const lines = pending.split('\n'); pending = lines.pop()!.slice(-65536);
          for (const line of lines) observe(line);
          controller.enqueue(chunk);
        },
        flush() { assertModelGeneration(isCurrent); observe(pending + decoder.decode()); if (ledger.settle(id, 'completed', usage.value)) throw new BudgetBlocked('model_usage_exceeded_reservation'); ledger.checkAdmission(attribution); },
      }));
      // Interrupted streams retain an inflight/unknown reservation, including
      // process death, rather than advertising zero consumption.
      return new Response(observed, { status: response.status, headers: response.headers });
    } catch (error) { if (!isCurrent || isCurrent()) ledger.settle(id, 'network_unknown'); throw error; }
  };
}
