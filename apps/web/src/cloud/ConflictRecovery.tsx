import { useEffect, useState } from 'react';
import { Button } from '@heroui/react';
import { useTranslation } from 'react-i18next';
import { accountLifecycle } from '../client/account-lifecycle';
import { learningGenerationChanged, observeLearningCommands, readActiveLearningCommands, resolveLearningCommand } from '../client/learning';
import { confirmDialog, toast } from '../ui';

const labels = { queued: 'learningQueued', uncertain: 'learningUnconfirmed', conflict: 'learningConflict', confirmed: 'learningReceipt' } as const;

/** Only this page's commands have a retry or discard action. History is read-only. */
export default function ConflictRecovery() {
  const { t } = useTranslation(['settings', 'common']);
  const [lifetime] = useState(accountLifecycle.current);
  const [rows, setRows] = useState(() => readActiveLearningCommands(lifetime));
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    if (!lifetime?.current()) return;
    const unsubscribe = observeLearningCommands(lifetime, () => setRows(readActiveLearningCommands(lifetime)));
    const forget = lifetime.own(() => { unsubscribe(); setRows([]); });
    return () => { forget(); unsubscribe(); };
  }, [lifetime]);

  const resolve = async (operationId: string, action: 'retry' | 'discard') => {
    if (!lifetime?.current()) return;
    setBusy(operationId);
    try {
      if (action === 'discard' && !await confirmDialog({
        headline: t('conflictRecovery.discardTitle'), description: t('conflictRecovery.discardDescription'),
        confirmText: t('conflictRecovery.discardConfirm'), danger: true,
      })) return;
      await resolveLearningCommand(lifetime, operationId, action);
      if (lifetime.current()) toast.success(t(action === 'retry' ? 'conflictRecovery.retried' : 'conflictRecovery.discarded'));
    } catch (error) {
      if (lifetime.current()) toast.error((error as Error).message);
    } finally { setBusy(null); }
  };

  return <div className="flex flex-col gap-3" data-testid="cloud-conflict-recovery">
    {rows.map(row => <div key={row.operationId} className="flex flex-col gap-1 rounded-lg border border-default p-3">
      <span className="text-sm font-medium">{row.entities.join('、') || row.operationId}</span>
      <p className="text-xs text-muted" role="status">
        {t(`common:account.logoutDrafts.${labels[row.state]}`)}{row.error ? ` · ${row.error}` : ''}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" isDisabled={busy !== null} onPress={() => void resolve(row.operationId, 'discard')}>{t('conflictRecovery.keepCloud')}</Button>
        <Button size="sm" variant="secondary" isDisabled={busy !== null || row.error === learningGenerationChanged} onPress={() => void resolve(row.operationId, 'retry')}>{t('conflictRecovery.keepLocal')}</Button>
      </div>
    </div>)}
  </div>;
}
