/** No React/store imports: storage and API entrypoints can consult this without cycles. */
import { apiUrl } from '../api/base';
import { accountLifecycle } from '../client/account-lifecycle';
import { dataGeneration } from '../client/data-generation';
export const cloud = {
  enabled: false,
  userId: '',
};

export async function cloudRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase();
  // GET is safe to replay and is used for task polling. Do not blindly retry
  // POST/DELETE: task creation and cancellation may have reached the server
  // even when the browser lost the response.
  const replayable = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  const persistentSettings = method === 'PUT' && /^\/(config|model-settings|model-presets|bilibili\/credentials|web-search\/config)$/.test(path)
    || !replayable && (/^\/providers\//.test(path) || /^\/permissions\/[^/]+\/resolve$/.test(path))
    || /^(PUT|DELETE)$/.test(method) && /^\/mcp\//.test(path)
    || method === 'POST' && /^\/mcp(?:\/(?:import|catalog|call)|\/[^/]+\/(?:test|oauth\/(?:start|disconnect)))?$/.test(path);
  const lifetime = persistentSettings ? accountLifecycle.current() : undefined;
  if (persistentSettings && !lifetime) throw new Error('client_unauthenticated');
  const signal = lifetime ? (init.signal ? AbortSignal.any([init.signal, lifetime.signal]) : lifetime.signal) : init.signal ?? undefined;
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  if (lifetime) headers.set('x-wangke-data-epoch', dataGeneration(lifetime));
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      const response = await fetch(apiUrl(`/api/v1/cloud${path}`), {
        credentials: 'include', ...init, signal, headers,
      });
      const body = await response.json().catch(() => ({}));
      if (response.ok) { lifetime?.assertCurrent(); return body as T; }
      const retryable = replayable && (response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500);
      if (!retryable || attempt >= 2) {
        if (response.status === 401) window.dispatchEvent(new Event('cloud-session-expired'));
        throw Object.assign(new Error(body.error || `HTTP ${response.status}`), { status: response.status, detail: body });
      }
      await waitForCloudRetry(response.headers.get('retry-after'), attempt, signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = (error as { status?: unknown } | null)?.status;
      const transient = replayable && (status === undefined && /failed to fetch|load failed|network|socket|econnreset|econnaborted|etimedout|timed out|socket hang up|connection.*closed/i.test(message));
      if (!transient || attempt >= 2) throw error;
      await waitForCloudRetry(undefined, attempt, signal);
    }
  }
}

async function waitForCloudRetry(retryAfter: string | null | undefined, attempt: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const seconds = retryAfter == null ? NaN : Number(retryAfter);
  const retryAfterMs = Number.isFinite(seconds)
    ? seconds * 1000
    : retryAfter && !Number.isNaN(Date.parse(retryAfter)) ? Date.parse(retryAfter) - Date.now() : undefined;
  const delay = retryAfterMs == null
    ? Math.min(4000, 250 * 2 ** attempt) + Math.floor(Math.random() * 250)
    : Math.min(30_000, Math.max(0, retryAfterMs));
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, delay);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
