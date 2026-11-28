import type { ClientRuntime } from '@wangke/client-core';
import { API_BASE_URL } from '../api/base';
import { cloud } from '../cloud/state';
import { accountLifecycle, accountLifetime, invalidateAccountLifetime, type AccountLifetime } from './account-lifecycle';
import { dataGeneration, hasDataGeneration } from './data-generation';

let active: { lifetime: AccountLifetime; ready: Promise<ClientRuntime>; runtime?: ClientRuntime } | undefined;

/** Browser account resources share the runtime's terminal invalidation point. */
export function onServerRuntimeDisposed(dispose: () => void): () => void {
  return accountLifecycle.onDisposed(dispose);
}

/** Browser carrier only. Workers retain their separate capability client. */
export function serverRuntime(account: string): Promise<ClientRuntime> {
  if (!account) return Promise.reject(new Error('client_unauthenticated'));
  if (!cloud.enabled || cloud.userId !== account) return Promise.reject(new Error('client_account_changed'));
  const lifetime = accountLifetime(account);
  if (active?.lifetime === lifetime) return active.ready;
  const base = new URL(`${API_BASE_URL || location.origin}/`, location.href).href;
  // client-core 会带出 remote-artifacts 生成码、zod 与 @deepseek-ai/*(合计约 130KB gzip),
  // 只有登录后的云同步才需要,动态 import 别让它占入口首屏。
  const ready = import('@wangke/client-core').then(({ createClientRuntime }) => createClientRuntime({ server: base, account, scope: 'account' }, {
    interactions: 'answer', location,
    transport: {
      streamBaseUrl: base,
      fetch: (url, init) => {
        lifetime.assertCurrent();
        // Disposing a runtime also terminates its unary HTTP carrier. Without
        // this, pagehide/account changes leave receipt/read requests in flight.
        const signal = init?.signal ? AbortSignal.any([lifetime.signal, init.signal]) : lifetime.signal;
        const target = typeof url === 'string' ? new URL(url.replace(/^\//, ''), base) : url;
        const headers = new Headers(init?.headers);
        // The cookie can change across tabs without invalidating this tab's
        // memory. The host compares this claim to the authenticated principal.
        headers.set('x-wangke-account', lifetime.account);
        if (hasDataGeneration(lifetime)) headers.set('x-wangke-data-epoch', dataGeneration(lifetime));
        return fetch(target, { ...init, headers, credentials: 'include', signal });
      },
    },
  }).then(async runtime => {
    lifetime.own(() => runtime.dispose());
    lifetime.assertCurrent();
    if (active?.lifetime === lifetime) active.runtime = runtime;
    return runtime;
  }));
  active = { lifetime, ready };
  lifetime.own(() => { if (active?.lifetime === lifetime) active = undefined; });
  void ready.catch(() => { if (lifetime.current()) invalidateAccountLifetime(); });
  return ready;
}

/** Reject late cache/callback work even after its task stream has completed. */
export function isCurrentServerRuntime(runtime: ClientRuntime): boolean {
  return active?.runtime === runtime && active.lifetime.current();
}

export function disposeServerRuntime() {
  invalidateAccountLifetime();
}

if (typeof window !== 'undefined') {
  window.addEventListener('wangke:bot-session-ended', disposeServerRuntime);
  window.addEventListener('pagehide', disposeServerRuntime);
}
import.meta.hot?.dispose(disposeServerRuntime);
