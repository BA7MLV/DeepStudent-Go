import { validateSession } from '@wangke/contracts/server-dto';
import { request } from '../api/serverClient';
import { accountLifecycle } from '../client/account-lifecycle';
import { cloud } from './state';

let channel: BroadcastChannel | undefined;
export function announceSessionEnded() {
  channel?.postMessage('ended');
}

export function watchBrowserSession(end: () => void) {
  // Never persist or broadcast an identity, credential or private view.
  if (typeof BroadcastChannel !== 'undefined') channel = new BroadcastChannel('wangke-browser-session-v1');
  const currentChannel = channel;
  let ending = false;
  let parked = false;
  const onEnd = () => {
    if (!cloud.enabled || ending) return;
    ending = true;
    end();
  };
  const onMessage = (event: MessageEvent) => { if (event.data === 'ended') onEnd(); };
  currentChannel?.addEventListener('message', onMessage);

  let checking: AbortSignal | undefined;
  const check = () => {
    const lifetime = accountLifecycle.current();
    if (parked || ending || !cloud.enabled || document.visibilityState !== 'visible' || !lifetime?.current() || checking === lifetime.signal) return;
    const signal = checking = lifetime.signal;
    void request('/auth/session', { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }, validateSession)
      .then(session => { if (lifetime.current() && (!session.authenticated || session.user?.id !== lifetime.account)) onEnd(); })
      .catch(() => { /* Disconnection does not prove the session has ended. */ })
      .finally(() => { if (checking === signal) checking = undefined; });
  };

  // Hide the old document before the browser can snapshot it. On return the
  // next visible document must pass the fresh auth gate, not resume old DOM.
  const park = (event: PageTransitionEvent) => {
    // A parked document never resumes its old lifetime and does not need
    // broadcast delivery; some browsers exclude an open channel from BFCache.
    currentChannel?.close();
    if (channel === currentChannel) channel = undefined;
    if (event.persisted && cloud.enabled) {
      parked = true;
      document.documentElement.style.display = 'none';
    }
  };
  const resume = (event: PageTransitionEvent) => { if (event.persisted && parked) onEnd(); };

  window.addEventListener('cloud-session-expired', onEnd);
  window.addEventListener('focus', check);
  window.addEventListener('pagehide', park);
  window.addEventListener('pageshow', resume);
  document.addEventListener('visibilitychange', check);
  return () => {
    currentChannel?.close();
    if (channel === currentChannel) channel = undefined;
    window.removeEventListener('cloud-session-expired', onEnd);
    window.removeEventListener('focus', check);
    window.removeEventListener('pagehide', park);
    window.removeEventListener('pageshow', resume);
    document.removeEventListener('visibilitychange', check);
  };
}
