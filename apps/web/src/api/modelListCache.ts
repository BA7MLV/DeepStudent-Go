import type { ModelListConnection } from '@wangke/study-core/model/types';
import type { AccountLifetime } from '../client/account-lifecycle';
import type { DiscoveredModel } from './modelDiscoveryData';

export type { ModelListConnection } from '@wangke/study-core/model/types';

/** 仅内存使用；不要将此值写入日志或持久化。 */
export function modelListIdentity(connection: ModelListConnection): string {
  return JSON.stringify([connection.baseUrl.trim().replace(/\/+$/, ''), connection.protocol ?? 'openai-chat',
    connection.apiKey.trim(), connection.credentials ?? null, connection.cacheScope ?? null]);
}

export async function modelListCacheKey(connection: ModelListConnection): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(modelListIdentity(connection)));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

const TTL_MS = 24 * 3600 * 1000;
const MAX_CONNECTIONS = 32;
interface ListEntry { ids: string[]; models: DiscoveredModel[]; updatedAt: number }
const caches = new WeakMap<AccountLifetime, Map<string, ListEntry>>();

function cacheFor(lifetime: AccountLifetime) {
  lifetime.assertCurrent();
  let cache = caches.get(lifetime);
  if (!cache) {
    cache = new Map();
    caches.set(lifetime, cache);
    lifetime.own(() => { caches.delete(lifetime); });
  }
  return cache;
}

/** 私有 /models 发现，不同账户生命周期不能读到同一个结果。空列表也是一次成功。 */
export function readModelList(lifetime: AccountLifetime, key: string) {
  const entry = cacheFor(lifetime).get(key);
  return entry ? { ...structuredClone(entry), stale: Date.now() - entry.updatedAt >= TTL_MS } : null;
}

export function writeModelList(lifetime: AccountLifetime, key: string, models: DiscoveredModel[]) {
  const cache = cacheFor(lifetime);
  cache.delete(key);
  cache.set(key, { ids: models.map(model => model.id), models: structuredClone(models), updatedAt: Date.now() });
  if (cache.size > MAX_CONNECTIONS) cache.delete(cache.keys().next().value!);
}

export function pruneModelLists(lifetime: AccountLifetime, keepKeys: readonly string[]) {
  const keep = new Set(keepKeys), cache = cacheFor(lifetime);
  for (const key of cache.keys()) if (!keep.has(key)) cache.delete(key);
}

export function clearModelLists(lifetime: AccountLifetime) {
  cacheFor(lifetime).clear();
}
