import { useCallback, useEffect, useMemo, useReducer } from 'react';
import type { BotTextDraft, BotTextDraftWrite } from '@wangke/contracts/server-dto';
import { serverClient, ServerApiError } from '../api/serverClient';
import type { AccountLifetime } from '../client/account-lifecycle';
import { dataGeneration } from '../client/data-generation';
import { assertNotReviewingExit, isExitReviewOpen } from '../client/exit-review';

type Issue = 'load' | 'conflict' | 'unconfirmed' | 'rejected' | 'generation';
type FrozenDraft = BotTextDraftWrite & { epoch: string };
type Entry = { confirmed?: BotTextDraft; frozen?: FrozenDraft; busy?: boolean; issue?: Issue };

/** Same-page memory only. Reopening a thread in this workspace keeps the
 * observed revision, including the original base while a save is uncertain. */
export function useBotTextDrafts(lifetime: AccountLifetime | undefined, threadId: string | null) {
  const entries = useMemo(() => new Map<string, Entry>(), [lifetime]);
  const rejected = useMemo(() => new Map<string, { threadId: string; original: FrozenDraft }>(), [lifetime]);
  const [, refresh] = useReducer(value => value + 1, 0);
  const load = useCallback(async (id: string) => {
    const current = entries.get(id);
    if (!lifetime?.current() || current?.busy || current?.frozen) return;
    entries.set(id, { busy: true });
    refresh();
    try {
      const confirmed = await serverClient.botTextDraft(id, lifetime);
      entries.set(id, { confirmed });
    } catch {
      entries.set(id, { issue: 'load' });
    } finally {
      if (lifetime.current()) refresh();
    }
  }, [entries, lifetime]);
  useEffect(() => {
    if (threadId && !entries.has(threadId)) void load(threadId);
  }, [entries, load, threadId]);

  const write = async (id: string, text: string | null, action: 'write' | 'retry' | 'exit-save' = 'write') => {
    const entry = entries.get(id);
    if (!lifetime?.current() || !entry?.confirmed || entry.busy || (action === 'retry' ? !entry.frozen : !!entry.frozen || !!entry.issue)) throw new Error('bot_text_draft_not_ready');
    if (action === 'exit-save') {
      if (!isExitReviewOpen(lifetime) || entry.confirmed.text !== null) throw new Error('bot_text_draft_not_ready');
    } else assertNotReviewingExit(lifetime);
    const frozen = entry.frozen ?? { operationId: crypto.randomUUID(), expected: entry.confirmed.revision, text, epoch: dataGeneration(lifetime) };
    entries.set(id, { ...entry, frozen, busy: true, issue: undefined });
    refresh();
    try {
      const { epoch: _epoch, ...payload } = frozen;
      const { revision } = await serverClient.writeBotTextDraft(id, payload, lifetime);
      entries.set(id, { confirmed: { revision, text: frozen.text } });
    } catch (error) {
      if (lifetime.current()) {
        const code = error instanceof Error ? error.message : '';
        const issue = code === 'records_generation_changed' ? 'generation'
          : code === 'bot_text_draft_conflict' || code === 'operation_id_conflict' ? 'conflict'
          : error instanceof ServerApiError && [400, 401, 403, 404, 413].includes(error.status) ? 'rejected' : 'unconfirmed';
        entries.set(id, { confirmed: entry.confirmed, issue, frozen: issue === 'unconfirmed' ? frozen : undefined });
        if (issue !== 'unconfirmed') rejected.set(frozen.operationId, { threadId: id, original: frozen });
      }
      throw error;
    } finally {
      if (lifetime.current()) refresh();
    }
  };
  return { entries, rejected, load, write: (id: string, text: string | null) => write(id, text), exitSave: (id: string, text: string) => write(id, text, 'exit-save'), retry: (id: string) => write(id, null, 'retry') };
}
