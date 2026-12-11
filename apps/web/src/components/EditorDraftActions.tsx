import { Button, Dropdown } from '@heroui/react';
import { useTranslation } from 'react-i18next';
import type { EditorDraftContent } from '@wangke/contracts/editor-drafts';
import type { useEditorDraft } from '../client/useEditorDraft';
import { confirmDialog } from '../ui/feedback';
import { accountLifecycle } from '../client/account-lifecycle';
import { captureExitDispatch } from '../client/exit-review';
import { DismissOnPageScroll, useOverlayRoom } from '../ui/overlaySurface';
import { Sym } from '../ui/icons';

export function EditorDraftActions({ draft, original, saved, restore, outdated, inChat }: {
  draft: ReturnType<typeof useEditorDraft>; original?: EditorDraftContent;
  saved?: boolean; restore?: () => void; outdated?: boolean; inChat?: boolean;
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
    if (entry.confirmed?.content && !await confirmDialog({
      headline: t(inChat ? (content ? 'chat.replace' : 'chat.removeConfirm') : (content ? 'replace' : 'remove')),
      description: t(inChat ? (content ? 'chat.replaceHint' : 'chat.removeHint') : 'privateOnly'), danger: true,
    })) return;
    if (allowed()) await write(content);
  };
  if (inChat) {
    const stored = !!entry.confirmed?.content;
    // Keep recovery separate from normal actions and distinguish an unconfirmed delete from a save.
    if (entry.frozen || entry.issue) {
      const deleting = entry.frozen?.content === null;
      return <div className="course-chat__draft" data-testid="editor-draft-actions" aria-busy={entry.busy || undefined}>
        {entry.issue ? <span role="alert" className="text-danger">{t(entry.issue === 'unconfirmed' ? (deleting ? 'chat.deleteUnconfirmed' : 'chat.saveUnconfirmed') : entry.issue)}</span>
          : <span role="status">{t(deleting ? 'chat.deleting' : 'chat.saving')}</span>}
        {entry.issue && <div className="course-chat__draft-buttons">
          {entry.frozen ? <>
            <Button size="sm" variant="tertiary" data-testid="editor-draft-check" isDisabled={entry.busy} onPress={() => act(check())}>{t('chat.check')}</Button>
            <Button size="sm" variant="tertiary" isDisabled={entry.busy} onPress={() => act(write(null, 'retry'))}>{t(deleting ? 'chat.retryDelete' : 'chat.retrySave')}</Button>
          </> : <Button size="sm" variant="tertiary" isDisabled={entry.busy} onPress={() => act(refresh())}>{t('chat.refresh')}</Button>}
        </div>}
      </div>;
    }
    if (!ready) return null;
    return <div className="course-chat__draft" data-testid="editor-draft-actions">
      <span role="status">{t(saved ? 'chat.saved' : !stored ? 'chat.privateHint' : restore ? 'chat.available' : 'chat.inputKept')}</span>
      <div className="course-chat__draft-buttons">
        {restore ? <Button size="sm" variant="tertiary" data-testid="editor-draft-restore" onPress={restore}>{t('chat.restore')}</Button>
          : original && !saved && <Button size="sm" variant="tertiary" data-testid="editor-draft-save"
            onPress={() => act(change(original))}>{t(stored ? 'chat.update' : 'chat.save')}</Button>}
        {stored && <ChatDraftMenu label={t('chat.more')} removeLabel={t('chat.remove')} onRemove={() => act(change(null))} />}
      </div>
    </div>;
  }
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

function ChatDraftMenu({ label, removeLabel, onRemove }: { label: string; removeLabel: string; onRemove: () => void }) {
  const room = useOverlayRoom();
  return <DismissOnPageScroll>
    <Dropdown>
      <Button isIconOnly size="sm" variant="tertiary" aria-label={label} data-testid="editor-draft-menu"><Sym name="more_horiz" /></Button>
      <Dropdown.Popover placement="top end" data-overlay-popup {...room}>
        <Dropdown.Menu aria-label={label} onAction={onRemove}>
          <Dropdown.Item id="remove" textValue={removeLabel} data-testid="editor-draft-remove">
            <Sym name="delete" />{removeLabel}
          </Dropdown.Item>
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  </DismissOnPageScroll>;
}
