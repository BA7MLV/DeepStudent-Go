import { SessionQueueModel, type SessionQueueItem } from '@wangke/client-core';
import type { RuntimeTaskSubmit } from '@wangke/contracts/client-runtime';
import type { CloudTask } from '@wangke/contracts/cloud';
import type { ChatAttachment } from '../chat/attachments';
import { chatAttachmentOriginal } from '../store/chatAttachments';
import { cloud } from '../cloud/state';
import { createServerChatExecution } from './chat-server-execution';
import { accountLifecycle, type AccountLifetime } from './account-lifecycle';
import { dataGeneration } from './data-generation';
import { retireTaskOperation, taskOperationOrigin } from './task-command-lifetime';
import { registerPageOriginals } from './page-originals';
import { taskFailure, type TaskFailure } from '../utils/taskFailure';
import { captureExitDispatch } from './exit-review';

type Item = SessionQueueItem<ChatAttachment>;
type Journal = Parameters<typeof SessionQueueModel.commands<ChatAttachment, RuntimeTaskSubmit, CloudTask>>[0];
type Record = NonNullable<Parameters<Parameters<Journal['atomic']>[1]>[0]>;
function createQueueState() {
  return { draft: crypto.randomUUID(), sessions: new Map<string, number>(), rows: new Map<string, Record>(),
    failures: new Map<string, TaskFailure>(), claimed: new Set<string>() };
}
const states = new WeakMap<AccountLifetime, ReturnType<typeof createQueueState>>();
function queueState(lifetime: AccountLifetime) {
  const previous = states.get(lifetime);
  if (previous) return previous;
  const state = createQueueState();
  states.set(lifetime, state);
  lifetime.own(() => { states.delete(lifetime); state.rows.clear(); state.failures.clear(); state.sessions.clear(); });
  registerPageOriginals(lifetime, () => [...state.rows].map(([key, record]) => ({
    kind: record.state === 'pending' ? 'courseChatQueued' : 'courseChatSend', key,
    input: { ...record, originalText: record.item.originalText ?? record.item.text,
      files: (record.item.attachments ?? []).flatMap(attachment => {
        const file = chatAttachmentOriginal(attachment);
        return file ? [{ id: attachment.id, file }] : [];
      }) },
  })));
  return state;
}
export function beginChatDraft() {
  const lifetime = accountLifecycle.current();
  if (lifetime) queueState(lifetime).draft = crypto.randomUUID();
}

/** Same-page FIFO only. Historic rows are accessible via recovery/export, not this adapter. */
export function browserChatQueue() {
  const owner = accountLifecycle.current();
  const account = cloud.userId;
  const serverExecution = createServerChatExecution();
  const state = owner ? queueState(owner) : createQueueState();
  const { draft, sessions, rows, failures, claimed } = state;
  const current = () => account === cloud.userId && cloud.enabled && owner?.account === account && owner.current();
  const check = () => { if (!current()) throw new Error('client_account_changed'); };
  const assertIssued = (operationId: string) => {
    check();
    if (taskOperationOrigin(owner!, operationId) !== 'courseChat') throw new Error('task_original_requires_recovery');
  };
  const retire = (id: string) => {
    rows.delete(id);
    failures.delete(id);
    retireTaskOperation(owner!, id);
  };
  const exclusively = async (id: string, work: () => Promise<CloudTask>) => {
    assertIssued(id);
    if (claimed.has(id)) throw new Error('task_admission_uncertain');
    claimed.add(id);
    try { return await work(); }
    catch (error) { if (current() && rows.get(id)?.state === 'uncertain') failures.set(id, taskFailure(error)); throw error; }
    finally { claimed.delete(id); }
  };
  const journal: Journal = {
    async atomic(operationId, change) {
      assertIssued(operationId);
      const result = change(rows.get(operationId));
      if (result.record?.state === 'accepted') retire(operationId);
      else if (result.record) rows.set(operationId, result.record);
      return result.value;
    },
  };
  const commands = SessionQueueModel.commands<ChatAttachment, RuntimeTaskSubmit, CloudTask>(journal, {
    current,
    prepare: (request, item) => request.input.action === 'continue' ? request : {
      ...request, input: { ...request.input, text: item.text, attachments: JSON.parse(JSON.stringify(item.attachments ?? [])), explicitSkillIds: item.explicitSkillIds ?? [], ...(item.modelSelection ? { modelSelection: JSON.parse(JSON.stringify(item.modelSelection)) } : {}), ...(item.thinkingLevel ? { thinkingLevel: item.thinkingLevel } : {}) },
    },
    receipt: operationId => { check(); return serverExecution.receipt(operationId); },
    submit: (request, _operationId, canDispatch) => {
      check();
      return serverExecution.submit(request, canDispatch);
    },
  });
  return {
    current,
    async save(sessionId: number, item: Item) {
      check();
      await journal.atomic(item.operationId ?? item.id, old => ({
        record: old && old.state !== 'pending' ? old : { sessionId: sessionId === 0 ? sessions.get(draft) ?? 0 : sessionId, item: sessionId === 0 ? { ...item, draftOwner: draft } : item, state: 'pending' }, value: undefined,
      }));
    },
    async rekeyDraft(sessionId: number) {
      check();
      for (const [id, row] of rows) if (row.sessionId === 0 && row.item.draftOwner === draft) rows.set(id, { ...row, sessionId });
      sessions.set(draft, sessionId);
    },
    async remove(sessionId: number, ids: string[]) {
      check();
      for (const id of ids) {
        const row = rows.get(id);
        if (!claimed.has(id) && row?.sessionId === sessionId && row.state === 'pending') retire(id);
      }
    },
    async list(sessionId: number): Promise<Item[]> {
      if (!current()) return [];
      check();
      for (const [id, record] of [...rows]) {
        if (record.sessionId !== sessionId || record.state !== 'uncertain' || claimed.has(id)) continue;
        const receipt = await serverExecution.receipt(id).catch(() => undefined);
        check();
        if (receipt?.status === 'accepted' && receipt.task && !claimed.has(id) && rows.get(id) === record) retire(id);
      }
      return [...rows]
        .filter(([, row]) => row.sessionId === sessionId && (sessionId !== 0 || row.item.draftOwner === draft))
        .sort(([a, left], [b, right]) => (left.item.createdAt ?? 0) - (right.item.createdAt ?? 0) || a.localeCompare(b))
        .map(([id, row]) => ({ ...row.item, state: row.state, error: failures.get(id)?.reason }));
    },
    async submit(sessionId: number, item: Item, input: object, explicitRetry = false, dispatch?: () => boolean) {
      check();
      const operationId = item.operationId ?? item.id;
      const canDispatch = dispatch ?? captureExitDispatch(owner!);
      return exclusively(operationId, () => commands.execute(sessionId, { ...item, createdAt: item.createdAt ?? Date.now() },
        { operationId, epoch: dataGeneration(owner!), kind: 'chat', resource: `session:${sessionId}`, input: JSON.parse(JSON.stringify(input)) }, explicitRetry, canDispatch));
    },
    async retry(operationId: string): Promise<CloudTask | undefined> {
      assertIssued(operationId);
      if (claimed.has(operationId)) throw new Error('task_admission_uncertain');
      const record = rows.get(operationId), request = record?.request;
      if (!record || !request) return;
      const canDispatch = captureExitDispatch(owner!);
      return exclusively(operationId, () => commands.execute(record.sessionId, record.item, request, true, canDispatch));
    },
    /** Server attachments may have references outside this page. Local-only
     * bytes are historical originals, not a cache this queue can delete. */
    async releaseAttachment() {
      check();
    },
  };
}

/** Private recovery port: undefined means this is not a chat queue operation. */
export function retryQueuedChatOperation(operationId: string) {
  return browserChatQueue().retry(operationId);
}
