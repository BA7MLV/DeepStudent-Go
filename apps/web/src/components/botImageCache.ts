import { accountLifecycle } from '../client/account-lifecycle';
import { readAccountFile, watchAccountFileDenial } from '../store/cloudBlob';

/** Share byte downloads, not display capabilities. Each view revalidates
 * access and owns its own object URL until unmount or account disposal. */
export function acquireBotImage(url: string) {
  const lifetime = accountLifecycle.current();
  if (!lifetime) throw new Error('client_unauthenticated');
  const controller = new AbortController();
  let objectUrl: string | undefined;
  const release = () => {
    controller.abort();
    if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = undefined; }
    unregister();
    unwatch();
  };
  const unwatch = watchAccountFileDenial(url, lifetime, release);
  const unregister = lifetime.own(release);
  const promise = readAccountFile(url, controller.signal, lifetime).then(blob => {
    lifetime.assertCurrent();
    controller.signal.throwIfAborted();
    return objectUrl = URL.createObjectURL(blob);
  });
  return { promise, release, signal: controller.signal };
}
