import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { parseEditorDraft, parseEditorDraftReceipt, validEditorDraftContent, validEditorDraftKey, type EditorDraft, type EditorDraftContent, type EditorDraftKind, type EditorDraftWrite } from '@wangke/contracts/editor-drafts';
import { request, ServerApiError } from '../api/serverClient';
import { accountLifecycle, type AccountLifetime } from './account-lifecycle';
import { dataGeneration } from './data-generation';
import { assertNotReviewingExit, isExitReviewOpen } from './exit-review';
import { registerPageOriginals } from './page-originals';

type Issue = 'load' | 'conflict' | 'unconfirmed' | 'rejected';
type Frozen = EditorDraftWrite & { epoch: string };
type Entry = { confirmed?: EditorDraft; frozen?: Frozen; busy?: boolean; issue?: Issue };
type Journal = { entries: Map<string, Entry>; rejected: Map<string, { target: string; original: Frozen }>; listeners: Set<() => void> };
const journals = new WeakMap<AccountLifetime, Journal>();
const noop = () => {};
const noDraft = (): Entry | undefined => undefined;

function journalFor(lifetime: AccountLifetime) {
  const current = journals.get(lifetime);
  if (current) return current;
  const journal: Journal = { entries: new Map(), rejected: new Map(), listeners: new Set() };
  journals.set(lifetime, journal);
  lifetime.own(() => { journal.entries.clear(); journal.rejected.clear(); journal.listeners.clear(); journals.delete(lifetime); });
  registerPageOriginals(lifetime, () => [
    ...[...journal.entries].flatMap(([target, entry]) => entry.frozen ? [{
      kind: 'editorDraftSave' as const, key: entry.frozen.operationId, input: { target, ...entry.frozen },
    }] : []),
    ...[...journal.rejected].map(([key, input]) => ({ kind: 'editorDraftSave' as const, key, input })),
  ]);
  return journal;
}

function publish(journal: Journal, target: string, entry: Entry) {
  journal.entries.set(target, entry);
  for (const notify of journal.listeners) notify();
}

export function useEditorDraft(kind: EditorDraftKind, key: string | undefined) {
  const lifetime = accountLifecycle.current();
  const target = key && validEditorDraftKey(kind, key) ? `${kind}/${encodeURIComponent(key)}` : undefined;
  const path = `/editor-drafts/${target}`;
  const subscribe = useCallback((notify: () => void) => {
    if (!lifetime?.current() || !target) return noop;
    const journal = journalFor(lifetime);
    journal.listeners.add(notify);
    const unown = lifetime.own(notify);
    return () => { unown(); journal.listeners.delete(notify); };
  }, [lifetime, target]);
  const snapshot = useCallback(() => lifetime?.current() && target ? journals.get(lifetime)?.entries.get(target) : undefined, [lifetime, target]);
  const entry = useSyncExternalStore(subscribe, snapshot, noDraft);
  const refresh = useCallback(async () => {
    if (!lifetime?.current() || !target) return;
    const journal = journalFor(lifetime), before = journal.entries.get(target);
    if (before?.busy || before?.frozen) return;
    publish(journal, target, { ...before, busy: true });
    try {
      const confirmed = await request(path, { signal: lifetime.signal, cache: 'no-store' }, value => parseEditorDraft(kind, value));
      if (lifetime.current()) publish(journal, target, { confirmed });
    } catch {
      if (lifetime.current()) publish(journal, target, { ...before, busy: false, issue: 'load' });
    }
  }, [kind, lifetime, path, target]);
  useEffect(() => { if (!snapshot()) void refresh(); }, [refresh, snapshot]);

  const check = async () => {
    if (!lifetime?.current() || !target) return;
    const journal = journalFor(lifetime), before = journal.entries.get(target);
    if (!before?.frozen || before.busy) return;
    const { frozen } = before;
    publish(journal, target, { ...before, busy: true });
    try {
      const options = { signal: lifetime.signal, cache: 'no-store' as const };
      const receipt = await request(`${path}/receipts/${encodeURIComponent(frozen.operationId)}`, options, parseEditorDraftReceipt);
      lifetime.assertCurrent();
      if (receipt.status === 'missing') { publish(journal, target, before); return; }
      if (receipt.epoch !== frozen.epoch || receipt.revision !== frozen.operationId) throw new Error('protocol_editor_draft_receipt_mismatch');
      const confirmed = await request(path, options, value => parseEditorDraft(kind, value));
      lifetime.assertCurrent();
      if (confirmed.revision !== receipt.revision || JSON.stringify(confirmed.content) !== JSON.stringify(frozen.content)) {
        journal.rejected.set(frozen.operationId, { target, original: frozen });
        publish(journal, target, { confirmed, issue: 'conflict' });
      } else publish(journal, target, { confirmed });
    } catch {
      if (lifetime.current()) publish(journal, target, before);
    }
  };

  const write = async (content: EditorDraftContent | null, action: 'write' | 'exit-save' | 'retry' = 'write') => {
    if (!lifetime?.current() || !target) throw new Error('client_account_changed');
    if (action === 'exit-save') {
      if (!isExitReviewOpen(lifetime)) throw new Error('client_exit_review_closed');
    } else assertNotReviewingExit(lifetime);
    const journal = journalFor(lifetime), before = journal.entries.get(target);
    if (before !== entry || before?.busy || !before?.confirmed || (action === 'retry' ? !before.frozen : !!before.frozen || !!before.issue)
      || (action === 'exit-save' && !!before.confirmed.content)) throw new Error('editor_draft_not_ready');
    if (action !== 'retry' && !validEditorDraftContent(kind, content)) throw new Error('invalid_editor_draft');
    const epoch = dataGeneration(lifetime);
    const frozen = before.frozen ?? { operationId: crypto.randomUUID(), expected: before.confirmed.revision, content: structuredClone(content), epoch };
    if (frozen.epoch !== epoch) throw new Error('records_generation_changed');
    const { epoch: _epoch, ...payload } = frozen;
    const body = JSON.stringify(payload);
    publish(journal, target, { ...before, frozen, busy: true });
    try {
      const confirmed = await request(path, { method: 'PUT', signal: lifetime.signal, headers: { 'X-Wangke-Data-Epoch': epoch }, body }, value => parseEditorDraft(kind, value));
      lifetime.assertCurrent();
      if (confirmed.revision !== frozen.operationId || JSON.stringify(confirmed.content) !== JSON.stringify(frozen.content)) throw new Error('protocol_editor_draft_receipt_mismatch');
      publish(journal, target, { confirmed });
    } catch (error) {
      const issue = error instanceof ServerApiError && error.status === 409 ? 'conflict'
        : error instanceof ServerApiError && [400, 401, 403, 404, 413].includes(error.status) ? 'rejected' : 'unconfirmed';
      if (lifetime.current()) {
        if (issue !== 'unconfirmed') journal.rejected.set(frozen.operationId, { target, original: frozen });
        publish(journal, target, { confirmed: before.confirmed, issue, frozen: issue === 'unconfirmed' ? frozen : undefined });
      }
      throw error;
    }
  };
  const canSaveOnExit = !!entry?.confirmed && !entry.confirmed.content && !entry.busy && !entry.frozen && !entry.issue;
  return { entry, refresh, check, write, canSaveOnExit, enabled: !!lifetime && !!target };
}
