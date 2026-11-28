import { useLayoutEffect, useRef } from 'react';
import { accountLifecycle } from './account-lifecycle';
import { registerPageOriginals } from './page-originals';

export function usePageOriginals(read: Parameters<typeof registerPageOriginals>[1], enabled = true) {
  const lifetime = accountLifecycle.current();
  const current = useRef(read);
  useLayoutEffect(() => { current.current = read; }, [read]);
  useLayoutEffect(() => {
    if (!enabled || !lifetime?.current()) return;
    return registerPageOriginals(lifetime, () => current.current());
  }, [enabled, lifetime]);
}
