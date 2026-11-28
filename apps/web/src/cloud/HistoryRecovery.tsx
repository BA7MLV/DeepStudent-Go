import { useEffect, useRef, useState } from 'react';
import { cloud } from './state';
import { db } from '../store/db';
import ExecutorRecovery from './ExecutorRecovery';
import ResourceRecovery from './ResourceRecovery';
import { preserveLegacyCloudData, reconcileLegacyReceipts } from './legacy-migration';

/** This module is loaded only after the user opens Settings → Data → History.
 * Preservation is local-only. Checking server receipts needs a separate action. */
export default function HistoryRecovery() {
  const [scope] = useState(() => ({ owner: cloud.userId, database: db }));
  const lifetime = useRef(0);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const generation = ++lifetime.current;
    const current = () => generation === lifetime.current && scope.owner === cloud.userId && scope.database === db;
    void preserveLegacyCloudData().catch(() => {
      if (current()) setMessage('部分历史证据未能复制；旧库未改变，仍可查看并完整导出。');
    }).finally(() => { if (current()) setReady(true); });
    return () => { ++lifetime.current; };
  }, [scope]);
  const reconcile = async () => {
    const generation = lifetime.current;
    const current = () => generation === lifetime.current && scope.owner === cloud.userId && scope.database === db;
    if (!current()) return;
    setBusy(true); setMessage('');
    try {
      // Refresh evidence first, so an old writer's new bytes cannot be mistaken
      // for a previously checked original operation.
      await preserveLegacyCloudData();
      if (!current()) return;
      await reconcileLegacyReceipts();
      if (current()) {
        setMessage('原收据已核对，历史原稿保留，没有重新提交。');
        setRevision(value => value + 1);
      }
    } catch {
      if (current()) setMessage('服务器暂不可达或核对未完成；本地原稿仍可查看和完整导出。');
    } finally { if (current()) setBusy(false); }
  };
  return <div>
    <p>联网核对仅查询原收据。没有查到收据不代表可以重试，历史原稿仍可保留和导出。</p>
    <button type="button" disabled={!ready || busy} onClick={() => void reconcile()}>{busy ? '正在核对…' : '核对历史收据'}</button>
    {message ? <p role="status">{message}</p> : null}
    {ready ? <>
      <ResourceRecovery />
      <ExecutorRecovery key={revision} />
    </> : <p role="status">正在保全本地历史证据…</p>}
  </div>;
}
