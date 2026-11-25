import { useSyncExternalStore } from 'react';

function subscribe(changed: () => void) {
  window.addEventListener('online', changed);
  window.addEventListener('offline', changed);
  return () => {
    window.removeEventListener('online', changed);
    window.removeEventListener('offline', changed);
  };
}

const isOffline = () => !navigator.onLine;

export function useBrowserOffline() {
  return useSyncExternalStore(subscribe, isOffline);
}
