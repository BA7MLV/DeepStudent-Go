import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@heroui/react';
import { accountLifecycle } from '../client/account-lifecycle';
import type { checkOriginalBrowserReceipt } from './browser-storage';

export function OriginalReceiptLookup() {
  const { t } = useTranslation('settings', { keyPrefix: 'browserStorage.receipt' });
  const [operationId, setOperationId] = useState('');
  const [result, setResult] = useState<Awaited<ReturnType<typeof checkOriginalBrowserReceipt>> | 'error'>();
  const [busy, setBusy] = useState(false);
  useEffect(() => accountLifecycle.onDisposed(() => { setOperationId(''); setResult(undefined); setBusy(false); }), []);
  const check = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const lifetime = accountLifecycle.current();
    if (!lifetime?.current() || busy) return;
    setBusy(true); setResult(undefined);
    try {
      const { checkOriginalBrowserReceipt } = await import('./browser-storage');
      lifetime.assertCurrent();
      const status = await checkOriginalBrowserReceipt(operationId.trim());
      if (lifetime.current()) setResult(status);
    } catch { if (lifetime.current()) setResult('error'); }
    finally { if (lifetime.current()) setBusy(false); }
  };
  return <details className="mt-3">
    <summary className="cursor-pointer text-sm">{t('title')}</summary>
    <p className="my-2 text-sm text-muted">{t('hint')}</p>
    <form className="flex flex-wrap items-end gap-2" onSubmit={event => void check(event)}>
      <label className="flex min-w-0 flex-col text-sm">
        {t('operationId')}
        <input className="rounded-md border border-border bg-surface px-2 py-1 font-mono" value={operationId}
          onChange={event => { setOperationId(event.target.value); setResult(undefined); }} spellCheck={false} maxLength={100} disabled={busy} required />
      </label>
      <Button size="sm" variant="secondary" type="submit" isDisabled={busy || !/^[a-zA-Z0-9_-]{16,100}$/.test(operationId.trim())}>{t(busy ? 'checking' : 'check')}</Button>
    </form>
    {result ? <p className="mt-2 text-sm" role="status">{t(result)}</p> : null}
  </details>;
}
