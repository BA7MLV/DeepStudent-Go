import { request } from '../api/serverClient';
import { accountLifecycle } from './account-lifecycle';
import { dataGeneration } from './data-generation';

export async function accountHttpWrite<T>(path: string, init: RequestInit): Promise<T> {
  const lifetime = accountLifecycle.current();
  if (!lifetime) throw new Error('client_unauthenticated');
  const headers = new Headers(init.headers);
  headers.set('x-wangke-data-epoch', dataGeneration(lifetime));
  // serverClient.request merges a plain header object with its JSON defaults.
  const result = await request<T>(path, { ...init, headers: Object.fromEntries(headers),
    signal: init.signal ? AbortSignal.any([init.signal, lifetime.signal]) : lifetime.signal });
  lifetime.assertCurrent();
  return result;
}
