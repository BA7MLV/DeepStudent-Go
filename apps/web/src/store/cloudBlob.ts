import { apiUrl } from '../api/base';
import { cloud } from '../cloud/state';
import { accountLifetime, type AccountLifetime } from '../client/account-lifecycle';
import i18n from '../i18n';

/** Committed projections retain immutable server file references, not bytes.
 * Historical local rows/drafts can still contain real Blobs. */
export interface CloudBlobReference { $file: string; type?: string }
export type StoredBlob = Blob | CloudBlobReference;
export const isCloudBlob = (value: StoredBlob): value is CloudBlobReference => !(value instanceof Blob) && typeof value?.$file === 'string';

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 128;
const MAX_CONCURRENT = 4;
interface CacheEntry { blob: Blob; etag: string }
interface Downloads {
  lifetime: AccountLifetime; pending: Map<string, Promise<Blob>>; active: number; waiting: (() => void)[];
  cache: Map<string, CacheEntry>; bytes: number; denial: Map<string, Set<() => void>>;
}
let downloads: Downloads | undefined;

function accountDownloads() {
  const lifetime = accountLifetime(cloud.userId);
  if (downloads?.lifetime === lifetime) return downloads;
  const state: Downloads = { lifetime, pending: new Map(), active: 0, waiting: [], cache: new Map(), bytes: 0, denial: new Map() };
  downloads = state;
  lifetime.own(() => {
    if (downloads === state) downloads = undefined;
    for (const wake of state.waiting.splice(0)) wake();
    state.pending.clear();
    state.denial.clear();
    state.cache.clear(); state.bytes = 0;
  });
  return state;
}

function assertFileAccount(lifetime: AccountLifetime) {
  lifetime.assertCurrent();
  if (!cloud.enabled || lifetime.account !== cloud.userId) throw new Error('client_account_changed');
}

/** An observed denial also retires any already mounted previews of this URL. */
export function watchAccountFileDenial(url: string, lifetime: AccountLifetime, listener: () => void) {
  assertFileAccount(lifetime);
  const { denial } = accountDownloads();
  const listeners = denial.get(url) ?? new Set();
  denial.set(url, listeners);
  listeners.add(listener);
  return () => { if (listeners.delete(listener) && !listeners.size && denial.get(url) === listeners) denial.delete(url); };
}

function drop(state: Downloads, id: string) {
  state.bytes -= state.cache.get(id)?.blob.size ?? 0;
  state.cache.delete(id);
}

function retain(state: Downloads, id: string, entry: CacheEntry) {
  drop(state, id);
  if (entry.blob.size > MAX_BYTES) return;
  state.cache.set(id, entry);
  state.bytes += entry.blob.size;
  for (const key of state.cache.keys()) {
    if (state.cache.size <= MAX_ENTRIES && state.bytes <= MAX_BYTES) break;
    drop(state, key);
  }
}

/** Demand-only read of a URL constructed by the authenticated file clients.
 * Cancelling a view stops its waiter, not another view's shared download. */
export async function readAccountFile(url: string, signal?: AbortSignal, lifetime?: AccountLifetime): Promise<Blob> {
  signal?.throwIfAborted();
  if (!cloud.enabled) throw new Error('invalid_cloud_file');
  if (lifetime) assertFileAccount(lifetime);
  const state = accountDownloads();
  state.lifetime.assertCurrent();
  let pending = state.pending.get(url);
  if (!pending) {
    pending = (async () => {
      while (state.active >= MAX_CONCURRENT) {
        await new Promise<void>(resolve => state.waiting.push(resolve));
        state.lifetime.assertCurrent();
      }
      state.lifetime.assertCurrent();
      state.active++;
      try {
        const cached = state.cache.get(url);
        const response = await fetch(url, {
          credentials: 'include', signal: AbortSignal.any([state.lifetime.signal, AbortSignal.timeout(30_000)]),
          // Bytes are immutable, authorization is not. Bypass the browser's
          // freshness cache and let the authenticated route validate before 304.
          cache: 'no-store', headers: cached?.etag ? { 'If-None-Match': cached.etag } : undefined,
        });
        state.lifetime.assertCurrent();
        if (response.status === 304 && cached?.etag) {
          retain(state, url, cached);
          return cached.blob;
        }
        if ([401, 403, 404].includes(response.status)) {
          drop(state, url);
          for (const denied of [...(state.denial.get(url) ?? [])]) denied();
        }
        if (!response.ok) throw new Error(i18n.t('fileLoadFailed', { ns: 'common', status: response.status }));
        const blob = await response.blob();
        state.lifetime.assertCurrent();
        const etag = response.headers.get('etag');
        if (etag) retain(state, url, { blob, etag });
        else drop(state, url);
        return blob;
      } finally { state.active--; state.waiting.shift()?.(); }
    })().finally(() => { state.pending.delete(url); });
    state.pending.set(url, pending);
  }
  let abort: (() => void) | undefined;
  try {
    const blob = signal ? await Promise.race([pending, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    })]) : await pending;
    state.lifetime.assertCurrent();
    signal?.throwIfAborted();
    return blob;
  } finally { if (abort) signal?.removeEventListener('abort', abort); }
}

export async function resolveCloudBlob(value: StoredBlob, signal?: AbortSignal): Promise<Blob> {
  signal?.throwIfAborted();
  if (value instanceof Blob) return value;
  if (!isCloudBlob(value) || !cloud.enabled) throw new Error('invalid_cloud_file');
  const lifetime = accountLifetime(cloud.userId);
  const blob = await readAccountFile(apiUrl(`/api/v1/files/${encodeURIComponent(value.$file)}`), signal, lifetime);
  assertFileAccount(lifetime);
  signal?.throwIfAborted();
  return value.type && value.type !== blob.type ? new Blob([blob], { type: value.type }) : blob;
}

/** Let the browser load images only near the viewport; no eager JS fetch/hash. */
export function cloudBlobUrl(value: StoredBlob): string | undefined {
  return isCloudBlob(value) ? apiUrl(`/api/v1/files/${encodeURIComponent(value.$file)}`) : undefined;
}
