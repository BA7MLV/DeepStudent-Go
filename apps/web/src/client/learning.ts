import type { ClientLearningCommand, ClientLearningEdit, ProjectionTable, RuntimeRecordsReceipt } from '@wangke/contracts/client-runtime';
import { apiUrl } from '../api/base';
import { serverClient } from '../api/serverClient';
import { db, type CardRow, type HandoutRow, type ChatRow, type ChatSessionRow, type SkillRow, type SkillRefRow } from '../store/db';
import type { InkStroke } from '../materials/ink';
import { cloud } from '../cloud/state';
import { serverRuntime, isCurrentServerRuntime } from './bootstrap';
import { commandDigest } from './command-digest';
import { accountLifecycle, accountLifetime, type AccountLifetime } from './account-lifecycle';
import { assertNotReviewingExit, captureExitDispatch } from './exit-review';
import { registerPageOriginals } from './page-originals';
import { dataGeneration as learningGeneration, generationChanged as learningGenerationChanged, hasDataGeneration } from './data-generation';
import { privateRecordRevision, readPrivateRecordSnapshot } from './private-records';
export { pinDataGeneration as pinLearningGeneration, dataGeneration as learningGeneration, generationChanged as learningGenerationChanged } from './data-generation';

export interface LearningCommandRow {
  sequence?: number;
  operationId: string;
  request: ClientLearningCommand;
  entities: string[];
  state: 'queued' | 'uncertain' | 'conflict' | 'confirmed';
  createdAt: number;
  wireRequest?: ClientLearningCommand;
  error?: string;
  receipt?: RuntimeRecordsReceipt;
  inputDigest?: string;
}
export const learningId = () => {
  const value = crypto.getRandomValues(new Uint32Array(2));
  return (value[0] & 0xfffff) * 0x100000000 + value[1] || 1;
};
type NewEdit<T = ClientLearningEdit> = T extends ClientLearningEdit ? Omit<T, 'mutationId'> : never;
export const learningEdit = (value: NewEdit): ClientLearningEdit => ({ ...value, mutationId: crypto.randomUUID() }) as ClientLearningEdit;
type ActiveCommand = LearningCommandRow & { request: ClientLearningCommand & { epoch: string };
  inputDigest: string; attempted?: boolean; uploadUncertain?: boolean; uploaded: Map<Blob, { $file: string; type: string }>;
};
type Journal = {
  rows: Map<string, ActiveCommand>; completed: Map<string, string>; discarded: Set<string>; listeners: Set<() => void>;
  chain: Promise<void>; busy: Set<string>; preparing: Map<ClientLearningCommand, string[]>;
};
const journals = new WeakMap<AccountLifetime, Journal>();

function activeLearning(lifetime: AccountLifetime) {
  lifetime.assertCurrent();
  const existing = journals.get(lifetime);
  if (existing) return existing;
  const journal: Journal = { rows: new Map(), completed: new Map(), discarded: new Set(), listeners: new Set(), chain: Promise.resolve(), busy: new Set(), preparing: new Map() };
  journals.set(lifetime, journal);
  lifetime.own(() => { journal.rows.clear(); journal.completed.clear(); journal.discarded.clear(); journal.listeners.clear(); journal.preparing.clear(); journals.delete(lifetime); });
  registerPageOriginals(lifetime, () => [
    ...readActiveLearningCommands(lifetime).map(row => ({
      kind: row.state === 'confirmed' ? 'learningReceipt' as const : row.state === 'conflict' ? 'learningConflict' as const : row.state === 'uncertain' ? 'learningUnconfirmed' as const : 'learningQueued' as const,
      key: row.operationId, input: row,
    })),
    ...[...journal.preparing].filter(([request]) => !journal.rows.has(request.operationId) && !journal.completed.has(request.operationId) && !journal.discarded.has(request.operationId))
      .map(([request, entities]) => ({ kind: 'learningQueued' as const, key: request.operationId, input: { request, entities } })),
  ]);
  return journal;
}

function notify(journal: Journal) {
  for (const listener of journal.listeners) listener();
}

export function readActiveLearningCommands(lifetime = accountLifecycle.current()): LearningCommandRow[] {
  if (!lifetime?.current()) return [];
  return [...(journals.get(lifetime)?.rows.values() ?? [])].map(({ attempted: _attempted, uploadUncertain: _uncertain, uploaded: _uploaded, ...row }) => row);
}

export function observeLearningCommands(lifetime: AccountLifetime, listener: () => void) {
  const { listeners } = activeLearning(lifetime);
  listeners.add(listener);
  listener();
  return () => { listeners.delete(listener); };
}

/** A page owns its original CAS input; neither receipt lookup nor a newer
 * projection is allowed to supply a replacement edit baseline. */
export async function queueLearning(edits: ClientLearningEdit[], entities: string[], id?: string) {
  const database = db, owner = cloud.userId;
  if (!cloud.enabled || !owner) throw new Error('client_unauthenticated');
  const lifetime = accountLifetime(owner), epoch = learningGeneration(lifetime);
  const operationId = id ?? crypto.randomUUID();
  const guard = () => { lifetime.assertCurrent(); if (database !== db || owner !== cloud.userId) throw new Error('client_account_changed'); };
  const versioned = edits.map(edit => {
    if (edit.kind !== 'conversationMessage' && edit.kind !== 'conversationSession' || !edit.expected) return edit;
    const table = edit.kind === 'conversationMessage' ? 'chats' : 'chatSessions';
    const baseRevision = privateRecordRevision(edit.expected, { table, key: edit.expected.id }, lifetime);
    return baseRevision === undefined || edit.baseRevision !== undefined ? edit : { ...edit, baseRevision };
  });
  const request = { operationId, epoch, edits: structuredClone(versioned) };
  const journal = activeLearning(lifetime);
  // The study ledger already exposes these seconds until registration succeeds.
  if (!request.edits.every(edit => edit.kind === 'studyTime')) journal.preparing.set(request, [...entities]);
  try {
    return await registerLearning(request, entities, !!id, journal, database, guard);
  } finally { journal.preparing.delete(request); }
}

async function registerLearning(request: ActiveCommand['request'], entities: string[], suppliedId: boolean, journal: Journal, database: typeof db, guard: () => void) {
  const { operationId } = request;
  // Transport mutation IDs and the study receipt timestamp are not user intent.
  const inputDigest = await commandDigest(request.edits.map(({ mutationId: _id, ...edit }) => {
    if (edit.kind !== 'studyTime') return edit;
    const { updatedAt: _time, ...delta } = edit;
    return delta;
  }));
  guard();
  if (journal.discarded.has(operationId)) throw new Error('learning_original_discarded');
  if (suppliedId && !journal.rows.has(operationId) && !journal.completed.has(operationId)) {
    const [historical, metadata, archived] = await Promise.all([
      database.table('_learningCommands').where('operationId').equals(operationId).first(),
      database.table('_cloudMeta').bulkGet([`learning-completed:${operationId}`, `learning-discarded:${operationId}`]),
      database.table('_historyTransactions').get(`learning:${operationId}`),
    ]);
    guard();
    if (historical || archived || metadata.some(Boolean)) throw new Error('learning_original_requires_recovery');
  }
  if (journal.discarded.has(operationId)) throw new Error('learning_original_discarded');
  const known = journal.rows.get(operationId)?.inputDigest ?? journal.completed.get(operationId);
  if (known !== undefined && known !== inputDigest) throw new Error('learning_operation_id_reused');
  if (known === undefined) {
    journal.rows.set(operationId, { operationId, request, inputDigest, entities: [...entities], state: 'queued', createdAt: Date.now(), uploaded: new Map() });
    notify(journal);
  }
  return operationId;
}

/** Background maintenance can confirm attempted edits, never dispatch a new
 * one. An explicit retry uses the same CAS inputs and operation ID. */
export async function drainLearning(entities?: readonly string[]) {
  await processLearning(entities);
}

async function processLearning(entities?: readonly string[], dispatch?: { id: string; allowed: () => boolean; retry?: boolean }) {
  const database = db, owner = cloud.userId;
  const lifetime = accountLifecycle.current(), journal = lifetime && journals.get(lifetime);
  if (!lifetime || !journal?.rows.size || !hasDataGeneration(lifetime)) return;
  const ids = [...journal.rows.keys()];
  const promise = journal.chain.then(async () => {
    lifetime.assertCurrent();
    const runtime = await serverRuntime(owner);
    const guard = () => { lifetime.assertCurrent(); if (database !== db || owner !== cloud.userId || !isCurrentServerRuntime(runtime)) throw new Error('client_account_changed'); };
    const update = (row: ActiveCommand, patch: Partial<ActiveCommand>) => { guard(); Object.assign(row, patch); notify(journal); };
    const blocked = new Set<string>();
    for (const id of ids) {
      guard();
      const row = journal.rows.get(id);
      if (!row) continue;
      const block = () => row.entities.forEach(entity => blocked.add(entity));
      if (entities && !row.entities.some(entity => entities.includes(entity))) { block(); continue; }
      if (row.error === learningGenerationChanged || row.error === 'learning_operation_id_reused') { block(); continue; }
      journal.busy.add(id);
      try {
        let canSend = dispatch?.id === id && dispatch.allowed() && (row.state === 'queued' || dispatch.retry) && !row.uploadUncertain
          && !row.entities.some(entity => blocked.has(entity));
        if (row.attempted && row.state !== 'confirmed') {
          const receipt = await serverClient.learningReceipt(id, lifetime.signal);
          guard();
          if (receipt.status === 'confirmed') {
            await assertLearningReceiptIdentity(row.request, receipt.receipt);
            update(row, { state: 'confirmed', receipt: receipt.receipt, error: undefined });
          }
          else if (receipt.status !== 'missing') canSend = false;
        }
        if (row.state !== 'confirmed' && canSend && dispatch?.allowed()) {
          const beforeWrite = () => { guard(); if (!dispatch.allowed()) throw new Error('client_exit_review_open'); };
          row.wireRequest ??= await encodeLearning(row.request, row, beforeWrite, lifetime.signal) as ClientLearningCommand;
          beforeWrite();
          // Set the exposure state synchronously at the transport boundary.
          row.attempted = true;
          const response = runtime.editLearning(row.wireRequest);
          update(row, { state: 'uncertain', error: undefined });
          const receipt = await response;
          await assertLearningReceiptIdentity(row.request, receipt);
          update(row, { state: 'confirmed', receipt, error: undefined });
        }
        if (row.state === 'confirmed' && row.receipt) {
          await verifyLearningReceipt(lifetime, row.request.epoch, row.receipt, runtime);
          guard();
          journal.completed.set(id, row.inputDigest);
          journal.rows.delete(id);
          notify(journal);
        } else block();
      } catch (error) {
        guard();
        const remote = error as { code?: string; detail?: { code?: string } };
        const reason = remote.code === 'client/conflict' ? 'learning_operation_id_reused' : remote.detail?.code ?? String((error as Error).message ?? error);
        const conflict = reason === learningGenerationChanged || reason === 'learning_receipt_identity_mismatch'
          || ['client/record-conflict', 'client/conflict', 'client/domain', 'gateway/forbidden', 'gateway/unauthorized'].includes(remote.code ?? '');
        update(row, { state: conflict ? 'conflict' : row.state === 'confirmed' ? 'confirmed' : row.attempted || row.uploadUncertain ? 'uncertain' : 'queued', error: reason });
        block();
      } finally { journal.busy.delete(id); }
    }
  });
  journal.chain = promise.catch(() => {});
  return promise;
}

async function assertLearningReceiptIdentity(request: ActiveCommand['request'], receipt: RuntimeRecordsReceipt) {
  if (receipt.epoch !== request.epoch) throw new Error(learningGenerationChanged);
  const [first] = request.edits;
  let accepted = request.edits.map(edit => edit.mutationId);
  if (first?.kind === 'clearStudySnapshot' || first?.kind === 'clearStudyTime') {
    // A signed aggregate clear expands to one deterministic mutation per date.
    if (receipt.versions.some(row => row.table !== 'studyDays' || typeof row.key !== 'string')) throw new Error('learning_receipt_identity_mismatch');
    const keys = new Set(receipt.versions.map(row => row.key));
    if (first.kind === 'clearStudyTime' && (receipt.versions.length !== first.expected.length
      || first.expected.some(day => !keys.has(day.date)))) throw new Error('learning_receipt_identity_mismatch');
    accepted = await Promise.all(receipt.versions.map(row => commandDigest(['clearStudyTime', first.mutationId, row.key])));
  }
  if (accepted.length !== receipt.accepted.length || accepted.some((id, index) => id !== receipt.accepted[index])) throw new Error('learning_receipt_identity_mismatch');
}

export async function verifyLearningReceipt(lifetime: AccountLifetime, epoch: string, receipt: RuntimeRecordsReceipt, runtime: Awaited<ReturnType<typeof serverRuntime>>) {
  if (receipt.epoch !== epoch) throw new Error(learningGenerationChanged);
  const { value } = await runtime.read({ kind: 'recordHead' });
  lifetime.assertCurrent();
  if (!value || typeof value !== 'object' || !('epoch' in value) || value.epoch !== epoch) throw new Error(learningGenerationChanged);
  const versions = [...new Map(receipt.versions.map(version => [JSON.stringify([version.table, version.key]), version])).values()];
  for (let start = 0; start < versions.length; start += 100) {
    const batch = versions.slice(start, start + 100);
    const snapshot = await readPrivateRecordSnapshot(batch.map(({ table, key }) => ({ table: table as ProjectionTable, key })));
    lifetime.assertCurrent();
    if (snapshot.epoch !== epoch) throw new Error(learningGenerationChanged);
    if (snapshot.records.some((row, i) => row.revision < batch[i].revision)) throw new Error('learning_receipt_projection_unavailable');
  }
}

type EditValue = ClientLearningCommand | Blob | null | string | number | boolean | EditValue[] | { [key: string]: EditValue | undefined };
async function encodeLearning(value: EditValue, row: ActiveCommand, beforeWrite: () => void, signal: AbortSignal): Promise<EditValue> {
  if (value instanceof Blob) {
    const known = row.uploaded.get(value);
    if (known) return known;
    beforeWrite();
    row.uploadUncertain = true;
    const response = await fetch(apiUrl('/api/v1/files'), { method: 'POST', credentials: 'include', signal, headers: {
      'content-type': 'application/octet-stream', 'x-file-name': 'learning-attachment', 'x-file-mime': value.type || 'application/octet-stream', 'x-wangke-data-epoch': row.request.epoch,
    }, body: value });
    if (response.status === 409) {
      const failure = await response.json().catch(() => null);
      if (failure?.error === learningGenerationChanged || failure?.message === learningGenerationChanged) throw Object.assign(new Error(learningGenerationChanged), { code: 'client/domain' });
    }
    if (!response.ok) throw new Error(`附件上传尚未确认（${response.status}）`);
    const file = await response.json();
    signal.throwIfAborted();
    if (typeof file?.id !== 'string' || !file.id) throw new Error('protocol_learning_file');
    const reference = { $file: file.id, type: value.type };
    row.uploaded.set(value, reference);
    row.uploadUncertain = false;
    return reference;
  }
  if (Array.isArray(value)) {
    const items = [];
    for (const item of value) items.push(await encodeLearning(item, row, beforeWrite, signal));
    return items;
  }
  if (value && typeof value === 'object') {
    const entries: [string, EditValue][] = [];
    for (const [key, item] of Object.entries(value)) if (item !== undefined) entries.push([key, await encodeLearning(item, row, beforeWrite, signal)]);
    return Object.fromEntries(entries);
  }
  return value;
}

export async function submitLearning(edits: ClientLearningEdit[], entities: string[], id?: string, waitProjection = true) {
  const database = db, owner = cloud.userId;
  const lifetime = accountLifetime(owner);
  const allowed = captureExitDispatch(lifetime);
  const guard = () => { lifetime.assertCurrent(); if (database !== db || owner !== cloud.userId) throw new Error('client_account_changed'); };
  const operationId = await queueLearning(edits, entities, id);
  guard();
  await processLearning(entities, { id: operationId, allowed });
  guard();
  const command = journals.get(lifetime)?.rows.get(operationId);
  if (command && (waitProjection || command.state !== 'confirmed')) throw new Error(command.error ?? (allowed() ? 'learning_edit_not_confirmed' : 'client_exit_review_open'));
}

export async function resolveLearningCommand(lifetime: AccountLifetime, operationId: string, action: 'retry' | 'discard') {
  lifetime.assertCurrent();
  const journal = journals.get(lifetime), row = journal?.rows.get(operationId);
  if (!journal || !row) throw new Error('learning_original_requires_recovery');
  if (journal.busy.has(operationId)) throw new Error('learning_edit_in_progress');
  if (action === 'discard') {
    journal.discarded.add(operationId);
    journal.rows.delete(operationId);
    notify(journal);
    return;
  }
  if (row.error === learningGenerationChanged || row.request.epoch !== learningGeneration(lifetime)) throw new Error(learningGenerationChanged);
  assertNotReviewingExit(lifetime);
  await processLearning(row.entities, { id: operationId, allowed: captureExitDispatch(lifetime), retry: true });
  lifetime.assertCurrent();
  if (journal.rows.has(operationId)) throw new Error(row.error ?? 'learning_edit_not_confirmed');
}

export async function editMessage(expected: ChatRow | null, value: ChatRow | null) {
  await submitLearning([learningEdit({ kind: 'conversationMessage', expected, value } as any)], [`message:${(value ?? expected)!.id}`, `session:${(value ?? expected)!.sessionId}`]);
}
export async function editSession(expected: ChatSessionRow | null, value: ChatSessionRow | null) {
  await submitLearning([learningEdit({ kind: 'conversationSession', expected, value } as any)], [`session:${(value ?? expected)!.id}`]);
}
export async function reviewCard(cardId: number, status: 0 | 1 | 2, expected: 0 | 1 | 2) {
  const database = db, lifetime = cloud.enabled ? accountLifetime(cloud.userId) : undefined;
  const row = cloud.enabled ? await (await import('./private-records')).readPrivateRecord<CardRow>('cards', cardId) : await database.cards.get(cardId);
  lifetime?.assertCurrent();
  if (database !== db) throw new Error('client_account_changed');
  if (!row) throw new Error('卡片已删除');
  await submitLearning([learningEdit({ kind: 'reviewCard', courseId: row.videoId, cardId, expected, status })], [`card:${cardId}`]);
}
export async function saveHandoutReading(handoutId: number, position: { anchor: string; offset: number }) {
  const database = db, lifetime = cloud.enabled ? accountLifetime(cloud.userId) : undefined, positionAt = Date.now();
  const row = cloud.enabled ? await (await import('./private-records')).readPrivateRecord<HandoutRow>('handouts', handoutId) : await database.handouts.get(handoutId);
  lifetime?.assertCurrent();
  if (database !== db) throw new Error('client_account_changed');
  if (row) await submitLearning([learningEdit({ kind: 'handoutReading', courseId: row.videoId, handoutId, position, positionAt })], [`handout:${handoutId}`]);
}
export async function addStudyTime(entries: [string, number][], operationId: string = crypto.randomUUID()) {
  if (!entries.length || entries.length > 32 || entries.some(([date, seconds]) => !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(seconds) || seconds <= 0)) throw new Error('invalid_study_delta');
  const lifetime = accountLifetime(cloud.userId);
  const allowed = captureExitDispatch(lifetime);
  const now = Date.now();
  const edits = entries.map(([date, seconds], index) => ({ kind: 'studyTime' as const, date, seconds, updatedAt: now, mutationId: `${operationId}:${index}` }));
  // Transfer ownership to the page's command before subtracting the counter.
  // A failed carrier never puts that same delta back into the counter.
  const entities = ['study:all', ...entries.map(([date]) => `study:${date}`)];
  await queueLearning(edits, entities, operationId);
  lifetime.assertCurrent();
  void processLearning(entities, { id: operationId, allowed }).catch(() => {});
}

export function captureStudyTimeWriter(lifetime = accountLifecycle.current()): (entries: [string, number][], operationId: string) => Promise<void> {
  return async (entries, operationId) => {
    if (!lifetime?.current() || cloud.userId !== lifetime.account) throw new Error('client_account_changed');
    await addStudyTime(entries, operationId);
  };
}
export async function clearStudyTime(expected: { date: string; seconds: number; updatedAt: number }[] | string, operationId: string = crypto.randomUUID()) {
  const edit = typeof expected === 'string' ? { kind: 'clearStudySnapshot' as const, snapshot: expected, mutationId: `${operationId}:clear` }
    : { kind: 'clearStudyTime' as const, expected, mutationId: `${operationId}:clear` };
  await submitLearning([edit], ['study:all'], operationId);
}
export async function saveAnnotations(materialId: string, remove: InkStroke[], add: InkStroke[], operationId: string = crypto.randomUUID(), pageDispatch?: () => boolean) {
  const edits: ClientLearningEdit[] = [...remove.map(expected => ({ kind: 'materialAnnotation' as const, expected, value: null })),
    ...add.map(value => ({ kind: 'materialAnnotation' as const, expected: null, value }))].map((edit, index) => ({ ...edit, mutationId: `${operationId}:${index}` }));
  if (pageDispatch) {
    const allowed = captureExitDispatch(accountLifetime(cloud.userId));
    await queueLearning(edits, [`ink:${materialId}`], operationId);
    // UI input must not wait for the carrier before accepting the next stroke.
    void processLearning([`ink:${materialId}`], { id: operationId, allowed: () => allowed() && pageDispatch() }).catch(() => {});
  } else await submitLearning(edits, [`ink:${materialId}`], operationId);
}
export async function saveSkillPackage(expected: SkillRow | null, value: SkillRow | null, references: Omit<SkillRefRow, 'skillId'>[], expectedReferences?: SkillRefRow[]) {
  const database = db;
  const lifetime = cloud.enabled ? accountLifetime(cloud.userId) : undefined;
  lifetime?.assertCurrent();
  const skillId = (value ?? expected)!.id!;
  const snapshot = expected && cloud.enabled ? await (await import('../skills/demand')).readSkillReferenceSnapshot(skillId) : undefined;
  const old = !expected ? [] : snapshot
    ? snapshot.records.map(row => ({ value: row.value as unknown as SkillRefRow, revision: row.revision }))
    : (await database.skillRefs.where('skillId').equals(skillId).toArray()).map(value => ({ value, revision: undefined }));
  lifetime?.assertCurrent();
  if (database !== db) throw new Error('client_account_changed');
  if (expectedReferences) {
    const canonical = (refs: SkillRefRow[]) => JSON.stringify(refs.map(ref => [ref.id, ref.skillId, ref.path, ref.body]).sort((a, b) => Number(a[0]) - Number(b[0])));
    // Do not silently overwrite reference edits made after this editor opened.
    // Subsequent races on existing rows are still guarded by their revisions.
    if (canonical(expectedReferences) !== canonical(old.map(ref => ref.value))) throw new Error('skill_references_changed');
  }
  const definition = learningEdit({ kind: 'skillDefinition', expected, value, ...(snapshot ? { referencesSnapshot: { epoch: snapshot.epoch, version: snapshot.version } } : {}) } as any);
  const removed = old.map(ref => learningEdit({ kind: 'skillReference', expected: ref.value, value: null, ...(ref.revision === undefined ? {} : { baseRevision: ref.revision }) } as any));
  const added = references.map(ref => learningEdit({ kind: 'skillReference', expected: null, value: { ...ref, id: learningId(), skillId } } as any));
  await submitLearning(value ? [definition, ...removed, ...added] : [...removed, definition], [`skill:${skillId}`]);
}
