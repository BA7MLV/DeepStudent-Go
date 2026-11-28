import { useRef, useState } from 'react';
import { Button } from '@heroui/react';
import { useTranslation } from 'react-i18next';
import type { AccountLifetime } from '../client/account-lifecycle';
import { readPageOriginals, type PageOriginalKind } from '../client/page-originals';
import { useResourceCommands } from '../client/resource-commands';
import { savePreferencesDuringExit, readCurrentPreferenceOriginals, usePreferenceSaveStatus } from './preferences';

const kinds = ['bot', 'botDraftSave', 'botSend', 'assistant', 'qa', 'artifact', 'courseChatQueued', 'courseChatSend', 'taskAdmission', 'handoutDraft', 'handoutQueuedSave', 'handoutSave', 'pluginDraft', 'quizDraft', 'learningQueued', 'learningUnconfirmed', 'learningConflict', 'learningReceipt', 'studyTime', 'editorDraftSave', 'resourceQueued', 'resourceUnconfirmed', 'resourceConflict', 'resourceFailed'] as const satisfies readonly PageOriginalKind[];

export function LogoutReview({ lifetime, counts, setConfirmBusy }: {
  lifetime: AccountLifetime; counts: ReadonlyMap<PageOriginalKind, number>; setConfirmBusy: (busy: boolean) => void;
}) {
  const { t } = useTranslation('common');
  const kindLabel = (kind: PageOriginalKind) => t(kind === 'editorDraftSave' ? 'editorDraft.unconfirmed' : `account.logoutDrafts.${kind}`);
  const preferences = usePreferenceSaveStatus(s => s.pending);
  useResourceCommands(s => s.issues); // Re-read the page originals as receipts arrive during review.
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [notice, setNotice] = useState('');
  const current = lifetime.current() ? readPageOriginals(lifetime) : [];
  const currentCounts = new Map<PageOriginalKind, number>();
  for (const { kind } of current) currentCounts.set(kind, (currentCounts.get(kind) ?? 0) + 1);
  const persistable = current.flatMap(({ kind, key, save }) => save ? [{ kind, key, save }] : []);
  const inflight = useRef(false);
  const run = async (action: () => Promise<void>, error: string) => {
    if (inflight.current || !lifetime.current()) return;
    inflight.current = true;
    setBusy(true);
    setConfirmBusy(true);
    setFailure('');
    setNotice('');
    try { await action(); }
    catch { if (lifetime.current()) setFailure(error); }
    finally { inflight.current = false; setBusy(false); setConfirmBusy(false); }
  };
  const download = async () => {
    const { encodeRecoveryValue, downloadRecoveryJson } = await import('./recovery-export');
    const page = readPageOriginals(lifetime).map(({ kind, key, input }) => ({ kind, key, input }));
    const preferences = readCurrentPreferenceOriginals(lifetime);
    const value = await encodeRecoveryValue({ format: 'wangke-page-originals-v1', page, preferences });
    downloadRecoveryJson(JSON.stringify(value), 'wangke-page-originals', lifetime);
  };
  const save = async (operationId: string) => {
    await savePreferencesDuringExit(lifetime, operationId);
    lifetime.assertCurrent();
    if (readCurrentPreferenceOriginals(lifetime).some(row => row.operationId === operationId)) throw new Error('preferences_not_confirmed');
  };
  const savePage = async (saveOriginal: () => Promise<void>) => {
    await saveOriginal();
    lifetime.assertCurrent();
    setNotice(t('account.logoutPageSaved'));
  };
  if (!counts.size && !currentCounts.size && !preferences.length && !failure) return null;
  return <section className="flex flex-col gap-2" data-testid="logout-review">
    <ul className="text-sm" aria-label={t('account.logoutPending')}>
      {kinds.map(kind => currentCounts.has(kind) ? <li key={kind}>{kindLabel(kind)}: {currentCounts.get(kind)}</li> : null)}
      {!!preferences.length && <li>{t('account.logoutDrafts.preferences')}: {preferences.length}</li>}
    </ul>
    <div className="flex flex-wrap gap-2">
      {(currentCounts.size > 0 || preferences.length > 0) && <Button size="sm" variant="secondary" isDisabled={busy} data-testid="logout-export-page"
        onPress={() => void run(download, t('account.logoutExportFailed'))}>{t('account.logoutExport')}</Button>}
      {preferences.filter(command => command.state !== 'conflict').map(command => <Button key={command.operationId} size="sm" variant="secondary" isDisabled={busy} data-testid="logout-save-preferences"
        onPress={() => void run(() => save(command.operationId), t('account.logoutSaveFailed'))}>{t('account.logoutSave')}: {command.request.changes.map(edit => edit.key).join(', ')}</Button>)}
      {persistable.map(({ kind, key, save }) => <Button key={`${kind}:${key}`} size="sm" variant="secondary" isDisabled={busy} data-testid="logout-save-page"
        onPress={() => void run(() => savePage(save), t('account.logoutPageSaveFailed'))}>{t('account.logoutSavePage', { kind: kindLabel(kind), key })}</Button>)}
    </div>
    {failure && <p className="text-danger text-sm" role="alert">{failure}</p>}
    {notice && <p className="text-sm" role="status">{notice}</p>}
  </section>;
}
