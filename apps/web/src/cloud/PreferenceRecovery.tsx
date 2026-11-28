import { useEffect, useState } from 'react';
import { db } from '../store/db';
import { cloud } from './state';
import { discardPreferenceIntent, inspectPreferenceCommand, isActivePreferenceCommand, usePreferenceSaveStatus } from './preferences';
import { useClock, useHealthyAge } from './quiet';
import { accountLifecycle } from '../client/account-lifecycle';

export default function PreferenceRecovery() {
  const pending = usePreferenceSaveStatus(state => state.pending);
  const saveError = usePreferenceSaveStatus(state => state.error);
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof inspectPreferenceCommand>>>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => accountLifecycle.onDisposed(() => { setDetail(undefined); setError(''); setBusy(false); }), []);
  const now = useClock(pending.length > 0);
  const age = useHealthyAge();
  const ids = pending.filter(row => row.state === 'conflict' || row.error && age(Number(/^preferences-(\d{13})-/.exec(row.operationId)?.[1]), now) >= 15000).map(row => row.operationId);
  const run = async (id: string, discard = false) => {
    const database = db, account = cloud.userId, lifetime = accountLifecycle.current();
    const current = () => lifetime?.current() && database === db && account === cloud.userId;
    if (!current()) return;
    setBusy(true); setError('');
    try {
      if (discard && detail) { discardPreferenceIntent(detail); setDetail(undefined); }
      else {
        const next = await inspectPreferenceCommand(id);
        if (current()) setDetail(next);
      }
    } catch (error) { if (current()) setError(String(error)); }
    finally { if (current()) setBusy(false); }
  };
  if (!ids.length && !detail && !error) return null;
  return <section className="bg-surface p-3" aria-label="偏好命令恢复">
    {ids.map(id => <p key={id}>偏好修改待确认 <button type="button" disabled={busy} onClick={() => void run(id)}>核对原命令 {id}</button></p>)}
    {detail ? <div>
      <p>{detail.command.operationId} · {detail.command.state} · 服务端收据 {detail.receipt.status}</p>
      <pre className="max-h-48 overflow-auto whitespace-pre-wrap">{JSON.stringify(detail, null, 2).slice(0, 10000)}</pre>
      <button type="button" onClick={() => {
        const url = URL.createObjectURL(new Blob([JSON.stringify(detail, null, 2)], { type: 'application/json' }));
        const link = document.createElement('a'); link.href = url; link.download = `preferences-${detail.command.operationId}.json`; link.click(); URL.revokeObjectURL(url);
      }}>导出原稿、操作 ID 与收据</button>
      <button type="button" disabled={busy} onClick={() => void run(detail.command.operationId)}>重新核对原收据</button>
      {isActivePreferenceCommand(detail.command.operationId) && detail.command.state === 'conflict' ? <button type="button" disabled={busy} onClick={() => void run(detail.command.operationId, true)}>放弃页面改动</button> : null}
      <button type="button" disabled={busy} onClick={() => setDetail(undefined)}>关闭核对</button>
    </div> : null}
    {error || ids.length && saveError ? <p role="alert">{error || saveError}</p> : null}
  </section>;
}
