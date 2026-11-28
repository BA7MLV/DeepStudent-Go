import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { accountLifetime } from '../client/account-lifecycle';
import { checkResourceHistoryReceipt, downloadResourceOriginal, inspectResourceHistory, listResourceHistory, readCurrentResourceText } from '../client/resources';
import { resourceOperationLabel, retryResourceCommand, startResourceCommands, useResourceCommands } from '../client/resource-commands';
import { cloud } from './state';

/** History opens originals locally. Checking a receipt is a separate action. */
export default function ResourceRecovery({ currentOnly = false }: { currentOnly?: boolean }) {
  const { t } = useTranslation('settings', { keyPrefix: 'browserStorage.resource' });
  const [lifetime] = useState(() => accountLifetime(cloud.userId));
  const issues = useResourceCommands(state => state.issues);
  const [history, setHistory] = useState<string[]>([]);
  const [detail, setDetail] = useState<{ id: string; label: string; original?: string; receipt?: 'confirmed' | 'missing' | 'unconfirmed'; current?: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (currentOnly) return;
    let stopped = false;
    void listResourceHistory().then(keys => { if (!stopped && lifetime.current()) setHistory(keys); })
      .catch(() => { if (!stopped && lifetime.current()) setError(true); });
    return () => { stopped = true; };
  }, [currentOnly, lifetime]);
  const run = async (action: () => Promise<void>) => {
    if (busy || !lifetime.current()) return;
    setBusy(true); setError(false);
    try { await action(); }
    catch { if (lifetime.current()) setError(true); }
    finally { if (lifetime.current()) setBusy(false); }
  };
  const inspect = (id: string) => run(async () => {
    const operation = currentOnly ? startResourceCommands(lifetime).get(id)?.value.request.operation : (await inspectResourceHistory(id)).operation;
    lifetime.assertCurrent();
    setDetail({ id, label: operation ? resourceOperationLabel(operation) : id, original: operation && 'text' in operation ? operation.text : undefined });
  });
  const selected = currentOnly ? issues.find(issue => issue.id === detail?.id) : undefined;
  if (!lifetime.current() || !(currentOnly ? issues.length : history.length) && !detail && !error) return null;
  return <section className="bg-surface p-3" aria-label={t('title')}>
    <h3>{t(currentOnly ? 'currentTitle' : 'historyTitle')}</h3>
    <p>{t(currentOnly ? 'currentHint' : 'historyHint')}</p>
    <div className="max-h-64 overflow-auto">
      {currentOnly ? issues.map(issue => <div key={issue.id} className="py-2">
        <p>{issue.label} · {t(`state.${issue.state}`)}</p>
        <p className="text-sm text-muted">{issue.message}</p>
        <button type="button" disabled={busy} data-operation-id={issue.id} onClick={() => void inspect(issue.id)}>{t('inspect')}</button>
      </div>) : history.map(key => <div key={key} className="py-2">
        <p>{key}</p>
        <button type="button" disabled={busy} data-operation-id={key} onClick={() => void inspect(key)}>{t('inspect')}</button>
      </div>)}
    </div>
    {detail ? <div>
      <p>{detail.label}</p>
      {detail.original !== undefined && <div className="grid gap-3 py-3 md:grid-cols-2">
        <label>{t('original')}<textarea readOnly value={detail.original} className="h-48 w-full bg-surface p-2" /></label>
        {detail.current !== undefined && <label>{t('serverText')}<textarea readOnly value={detail.current} className="h-48 w-full bg-surface p-2" /></label>}
      </div>}
      {selected?.state === 'conflict' && detail.original !== undefined && <button type="button" disabled={busy} onClick={() => void run(async () => {
        const current = await readCurrentResourceText(detail.id);
        lifetime.assertCurrent(); setDetail({ ...detail, current });
      })}>{t('compare')}</button>}
      {(!currentOnly || selected && selected.state !== 'queued') && <button type="button" disabled={busy || selected?.busy} onClick={() => void run(async () => {
        const receipt = currentOnly ? await startResourceCommands(lifetime).check(detail.id) : await checkResourceHistoryReceipt(detail.id);
        lifetime.assertCurrent();
        const status = receipt?.status;
        if (currentOnly && status === 'completed' && !startResourceCommands(lifetime).get(detail.id)) setDetail(undefined);
        else setDetail({ ...detail, receipt: status === 'completed' ? 'confirmed' : status === 'confirmed' || status === 'missing' ? status : 'unconfirmed' });
      })}>{t('check')}</button>}
      {detail.receipt && <p role="status">{t(`receipt.${detail.receipt}`)}</p>}
      {(!currentOnly || selected) && <button type="button" disabled={busy} onClick={() => void run(() => downloadResourceOriginal(detail.id, !currentOnly))}>{t('export')}</button>}
      {selected?.retryable && <button type="button" disabled={busy || selected.busy} onClick={() => void run(async () => {
        await retryResourceCommand(detail.id);
        if (lifetime.current()) setDetail(undefined);
      })}>{t('retry')}</button>}
      <button type="button" disabled={busy} onClick={() => setDetail(undefined)}>{t('close')}</button>
    </div> : null}
    {error ? <p role="alert">{t('actionFailed')}</p> : null}
  </section>;
}
