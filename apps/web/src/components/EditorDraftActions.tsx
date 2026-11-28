import { Button } from '@heroui/react';
import { useTranslation } from 'react-i18next';
import type { EditorDraftContent } from '@wangke/contracts/editor-drafts';
import type { useEditorDraft } from '../client/useEditorDraft';
import { confirmDialog } from '../ui/feedback';
import { accountLifecycle } from '../client/account-lifecycle';
import { captureExitDispatch } from '../client/exit-review';

export function EditorDraftActions({ draft, original, saved, restore, outdated }: {
  draft: ReturnType<typeof useEditorDraft>; original?: EditorDraftContent;
  saved?: boolean; restore?: () => void; outdated?: boolean;
}) {
  const { t } = useTranslation('common', { keyPrefix: 'editorDraft' });
  const { entry, refresh, check, write } = draft;
  if (!draft.enabled || !entry) return null;
  const ready = !!entry.confirmed && !entry.busy && !entry.frozen && !entry.issue;
  if (!entry.issue && !entry.frozen && !entry.confirmed?.content && !original) return null;
  const act = (work: Promise<void>) => { void work.catch(() => {}); };
  const change = async (content: EditorDraftContent | null) => {
    const lifetime = accountLifecycle.current();
    if (!lifetime) return;
    const allowed = captureExitDispatch(lifetime);
    if (entry.confirmed?.content && !await confirmDialog({ headline: t(content ? 'replace' : 'remove'), description: t('privateOnly'), danger: true })) return;
    if (allowed()) await write(content);
  };
  return <div className="flex flex-wrap items-center gap-1" data-testid="editor-draft-actions">
    {original && !saved && <Button size="sm" variant="tertiary" isDisabled={!ready} data-testid="editor-draft-save"
      onPress={() => act(change(original))}>{t('save')}</Button>}
    {entry.confirmed?.content && <>
      <Button size="sm" variant="tertiary" isDisabled={!ready || !restore} data-testid="editor-draft-restore" onPress={restore}>{t('restore')}</Button>
      <Button size="sm" variant="tertiary" isDisabled={!ready} data-testid="editor-draft-remove" onPress={() => act(change(null))}>{t('remove')}</Button>
    </>}
    {saved && <span role="status" className="text-xs text-muted">{t('saved')}</span>}
    {entry.frozen ? <>
      <Button size="sm" variant="secondary" data-testid="editor-draft-check" isDisabled={entry.busy} onPress={() => act(check())}>{t('check')}</Button>
      <Button size="sm" variant="secondary" isDisabled={entry.busy} onPress={() => act(write(null, 'retry'))}>{t('retry')}</Button>
    </>
      : entry.issue && <Button size="sm" variant="secondary" isDisabled={entry.busy} onPress={() => act(refresh())}>{t('refresh')}</Button>}
    {entry.issue && <span role="alert" className="text-xs text-danger">{t(entry.issue)}</span>}
    {outdated && <span role="alert" className="text-xs text-danger">{t('outdated')}</span>}
  </div>;
}
