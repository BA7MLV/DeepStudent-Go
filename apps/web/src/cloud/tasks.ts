import { cloud, cloudRequest } from './state';
import { db, type ChatRow, type HandoutRow } from '../store/db';
import { messageWidgets } from '../harness/widgetLayout';
import type { WidgetPayload } from '../harness/widgetRuntime';
import type { CloudTask, CloudTaskKind } from '@wangke/contracts/cloud';
import { taskAcceptsAnswer, taskOccupiesResource } from '@wangke/contracts/task-status';
import { create } from 'zustand';
import type { ProjectionTable, RuntimeRead, RuntimeRecordHead, RuntimeSnapshot, RuntimeTaskSubmit, RuntimeTask } from '@wangke/contracts/client-runtime';
import { flushPreferences } from './preferences';
import { captureExitDispatch } from '../client/exit-review';
import { drainLearning, readActiveLearningCommands } from '../client/learning';
import { taskFailure, type TaskFailure } from '../utils/taskFailure';
import { accountLifecycle, accountLifetime, type AccountLifetime } from '../client/account-lifecycle';
import { dataGeneration, generationChanged } from '../client/data-generation';
import { newTaskOperation, retireTaskOperation, taskOperationOrigin } from '../client/task-command-lifetime';
import { registerPageOriginals } from '../client/page-originals';
import { readPrivateRecordSnapshot, readPrivateRecord, waitPrivateRecord } from '../client/private-records';
import { readCollection } from '../client/collections';

interface PendingTaskCommand { command: RuntimeTaskSubmit; createdAt: number; failure?: TaskFailure }
export const usePendingTaskCommands = create<{ commands: PendingTaskCommand[] }>()(() => ({ commands: [] }));
const rememberUncertain = (command: RuntimeTaskSubmit, createdAt: number, failure?: TaskFailure) => usePendingTaskCommands.setState(state => ({ commands: [...state.commands.filter(item => item.command.operationId !== command.operationId), { command, createdAt, failure }] }));
const forgetUncertain = (operationId: string) => usePendingTaskCommands.setState(state => ({ commands: state.commands.filter(item => item.command.operationId !== operationId) }));
accountLifecycle.onDisposed(() => usePendingTaskCommands.setState({ commands: [] }));

type TaskAttempt = PendingTaskCommand & { busy: boolean; attempted: boolean };
const directAttempts = new WeakMap<AccountLifetime, Map<string, TaskAttempt>>();
function taskAttempts(lifetime: AccountLifetime) {
  const previous = directAttempts.get(lifetime);
  if (previous) return previous;
  const attempts = new Map<string, TaskAttempt>();
  directAttempts.set(lifetime, attempts);
  lifetime.own(() => { attempts.clear(); directAttempts.delete(lifetime); });
  registerPageOriginals(lifetime, () => [...attempts].map(([key, { command, createdAt, failure }]) => ({
    kind: 'taskAdmission', key, input: { command, createdAt, failure },
  })));
  return attempts;
}

// This is optional evidence for the exact-key read path, not an original or
// permission to dispatch. A fresh page deliberately falls back to a scope read.
const admissionProofs = new WeakMap<AccountLifetime, Map<string, string>>();
function rememberAdmission(lifetime: AccountLifetime, taskId: string, epoch: string) {
  lifetime.assertCurrent();
  let proofs = admissionProofs.get(lifetime);
  if (!proofs) {
    proofs = new Map();
    admissionProofs.set(lifetime, proofs);
    lifetime.own(() => { admissionProofs.delete(lifetime); });
  }
  proofs.delete(taskId);
  proofs.set(taskId, epoch);
  const oldest = proofs.keys().next();
  if (proofs.size > 256 && !oldest.done) proofs.delete(oldest.value);
}

export async function submitCloudTask(kind: CloudTaskKind, resource: string, input: Record<string, unknown>, operationId: string = newTaskOperation('direct')): Promise<CloudTask> {
  const lifetime = accountLifetime(cloud.userId);
  if (taskOperationOrigin(lifetime, operationId) !== 'direct') throw new Error('task_original_requires_recovery');
  const attempts = taskAttempts(lifetime);
  if (attempts.has(operationId)) throw new Error('task_admission_uncertain');
  const command: RuntimeTaskSubmit = { operationId, epoch: dataGeneration(lifetime), kind, resource, input: JSON.parse(JSON.stringify(input)) };
  const attempt = { command, createdAt: Date.now(), attempted: false, busy: false };
  attempts.set(operationId, attempt);
  return submitDirectAttempt(lifetime, attempt);
}

async function submitDirectAttempt(lifetime: AccountLifetime, attempt: TaskAttempt) {
  lifetime.assertCurrent();
  if (attempt.busy) throw new Error('task_admission_uncertain');
  const { command, createdAt } = attempt;
  attempt.busy = true;
  try {
    const task = await sendTaskCommand(lifetime, command, attempt.attempted, captureExitDispatch(lifetime), () => { attempt.attempted = true; });
    lifetime.assertCurrent();
    directAttempts.get(lifetime)?.delete(command.operationId);
    retireTaskOperation(lifetime, command.operationId);
    forgetUncertain(command.operationId);
    return task;
  } catch (error) {
    if (lifetime.current()) {
      attempt.failure = taskFailure(error);
      rememberUncertain(command, createdAt, attempt.failure);
    }
    throw error;
  } finally { attempt.busy = false; }
}

/** Only the course queue's current-page claim can reach this carrier. */
export function submitClaimedCourseTask(lifetime: AccountLifetime, command: RuntimeTaskSubmit, canDispatch: () => boolean): Promise<CloudTask> {
  if (taskOperationOrigin(lifetime, command.operationId) !== 'courseChat') throw new Error('task_original_requires_recovery');
  return sendTaskCommand(lifetime, command, false, canDispatch);
}

async function sendTaskCommand(lifetime: AccountLifetime, command: RuntimeTaskSubmit, lookupFirst: boolean, canDispatch: () => boolean, onSubmit?: () => void): Promise<CloudTask> {
  const account = cloud.userId;
  const { operationId, kind, input, epoch } = command;
  lifetime.assertCurrent();
  if (!cloud.enabled || account !== lifetime.account) throw new Error('client_account_changed');
  if (epoch !== dataGeneration(lifetime)) throw new Error(generationChanged);
  const database = db;
  const { serverRuntime, isCurrentServerRuntime } = await import('../client/bootstrap');
  lifetime.assertCurrent();
  const runtime = await serverRuntime(account);
  const assertCurrent = () => {
    lifetime.assertCurrent();
    if (database !== db || account !== cloud.userId || !cloud.enabled || !isCurrentServerRuntime(runtime) || runtime.signal.aborted) throw new Error('client_account_changed');
  };
  assertCurrent();
  if (lookupFirst) {
    const receipt = await runtime.taskAdmission(operationId);
    assertCurrent();
    if (receipt.status === 'accepted') {
      rememberAdmission(lifetime, receipt.task.id, epoch);
      return receipt.task;
    }
  }
  if (!canDispatch()) throw new Error('client_exit_review_open');
  if (kind === 'chat' && typeof input.sessionId === 'number') {
    // Admission depends on server configuration and this session's metadata,
    // not on downloading every account record/blob into IndexedDB.
    await flushPreferences(true);
    assertCurrent();
    const pending = () => readActiveLearningCommands(lifetime).filter(row => row.state !== 'confirmed' && row.request.epoch === epoch && row.entities.includes(`session:${input.sessionId}`));
    if (pending().length) {
      assertCurrent();
      await drainLearning([`session:${input.sessionId}`]);
      const unsettled = pending();
      if (unsettled.length) throw new Error(unsettled[0].error ?? 'conversation_session_not_confirmed');
    }
  } else if (!(kind === 'handoutEdit' && input.action === 'persist')) {
    // Reconcile confirmed effects without dispatching unrelated page originals.
    await flushPreferences(true);
    assertCurrent();
    await drainLearning();
  }
  // A manual handout edit carries the original complete CAS baseline. Admission
  // checks that baseline transactionally on the server; hydrating the entire
  // account first adds no dependency and must not silently rebase the editor.
  assertCurrent();
  if (!canDispatch()) throw new Error('client_exit_review_open');
  onSubmit?.();
  const task = await runtime.submitTask(command);
  assertCurrent();
  // A coalesced task can belong to another admission. Compare exact effects
  // only when this operation's receipt names this task.
  const admission = await runtime.taskAdmission(operationId).catch(() => undefined);
  assertCurrent();
  if (admission?.status === 'accepted' && admission.task.id === task.id) rememberAdmission(lifetime, task.id, epoch);
  return task;
}

export async function retryPendingTaskCommand(operationId: string) {
  const account = cloud.userId;
  const database = db, lifetime = accountLifetime(account);
  const origin = taskOperationOrigin(lifetime, operationId);
  if (origin === 'courseChat') {
    const { retryQueuedChatOperation } = await import('../client/chat-queue');
    lifetime.assertCurrent();
    return retryQueuedChatOperation(operationId);
  }
  if (origin === 'direct') {
    const attempt = directAttempts.get(lifetime)?.get(operationId);
    if (attempt) return submitDirectAttempt(lifetime, attempt);
    return;
  }
  // No current-page original: this branch is strictly read-only, even when
  // a historical row has the current generation or no receipt exists.
  const { serverRuntime, isCurrentServerRuntime } = await import('../client/bootstrap');
  const runtime = await serverRuntime(account);
  const assertCurrent = () => {
    lifetime.assertCurrent();
    if (account !== cloud.userId || database !== db || !cloud.enabled || !isCurrentServerRuntime(runtime) || runtime.signal.aborted) throw new Error('client_account_changed');
  };
  assertCurrent();
  const admission = await runtime.taskAdmission(operationId);
  assertCurrent();
  if (admission.status === 'accepted') return admission.task;
  throw new Error('task_original_requires_recovery');
}
export async function runCloudTask<T>(kind: CloudTaskKind, resource: string, input: Record<string, unknown>, onProgress?: (p: any) => void, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const lifetime = accountLifetime(cloud.userId);
  const task = await submitCloudTask(kind, resource, input);
  lifetime.assertCurrent();
  return waitCloudTask<T>(task, onProgress, signal);
}
/** Observe an already dispatched plugin task without submitting a second job. */
export async function waitCloudTask<T>(task: CloudTask, onProgress?: (p: any) => void, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!cloud.enabled) throw new Error('server_task_observer_required');
  const account = cloud.userId;
  const lifetime = accountLifetime(account);
  const { isCurrentServerRuntime, serverRuntime } = await import('../client/bootstrap');
  signal?.throwIfAborted();
  lifetime.assertCurrent();
  const runtime = await serverRuntime(account);
  signal?.throwIfAborted();
  const assertCurrent = () => {
    lifetime.assertCurrent();
    if (!isCurrentServerRuntime(runtime) || !cloud.enabled || cloud.userId !== runtime.identity.account) throw new Error('client_account_changed');
  };
  assertCurrent();
  // Serialize cache/widget work while the Model coalesces transient progress.
  // A detached view releases only its waiter; stopping a job is an explicit command.
  let work = Promise.resolve(), running = false, observing = true;
  let workFailure: { error: unknown } | undefined;
  let pending: CloudTask['progress'] | undefined;
  const observer = new AbortController();
  const observationSignal = AbortSignal.any([observer.signal, runtime.signal, ...(signal ? [signal] : [])]);
  try {
    const completed = await runtime.task(task.id).wait(observationSignal, current => {
      pending = current.progress;
      if (running) return;
      running = true;
      work = (async () => {
        try {
          while (pending !== undefined) {
            const progress = pending; pending = undefined;
            if (!observing || observationSignal.aborted) return;
            assertCurrent();
            if (progress && await syncTaskWidgets(progress) && observing && !observationSignal.aborted) {
              assertCurrent();
              onProgress?.(progress);
            }
          }
        } finally { running = false; }
      })();
      void work.catch(error => {
        workFailure ??= { error };
        // Cache/callback failure must reject this waiter now, not after a job
        // that may stay queued indefinitely. This never cancels the durable job.
        observer.abort(error);
      });
    });
    await work;
    if (workFailure) throw workFailure.error;
    observationSignal.throwIfAborted();
    assertCurrent();
    if (!await syncTaskWidgets(completed.progress)) await waitTaskWidgetOwner(completed.progress, observationSignal);
    assertCurrent();
    // Effects have no wire epoch yet. Only compare them when this lifetime has
    // admission-generation evidence, and the terminal task was read
    // between matching head identities. Recovery without proof uses an explicit
    // scoped refresh, never a global body feed or a silent no-op.
    const before = await taskReadEpoch(runtime);
    assertCurrent();
    const terminal = (await runtime.read({ kind: 'task', taskId: completed.id })).value as RuntimeTask;
    const after = await taskReadEpoch(runtime);
    assertCurrent();
    if (before !== after) throw new Error(generationChanged);
    if (terminal?.id !== completed.id || terminal.kind !== completed.kind || terminal.resource !== completed.resource || terminal.status !== 'completed' ||
      !terminal.input || typeof terminal.input !== 'object' || Array.isArray(terminal.input)) throw new Error('task_completion_unavailable');
    if (terminal.effects !== undefined && (!Array.isArray(terminal.effects) || terminal.effects.length > 1000 || terminal.effects.some(effect =>
      !effect || typeof effect.table !== 'string' || !(typeof effect.key === 'string' || Number.isSafeInteger(effect.key)) || !Number.isSafeInteger(effect.revision) || effect.revision < 0))) throw new Error('protocol_task_effects_projection');
    if (terminal.kind === 'handoutEdit' && terminal.input.action === 'persist') {
      if (after !== dataGeneration(lifetime)) throw new Error(generationChanged);
      const handoutId = (terminal.result as { handoutId?: number } | null)?.handoutId;
      if (typeof handoutId !== 'number' || !Number.isSafeInteger(handoutId) || handoutId !== terminal.input.handoutId) throw new Error('handout_receipt_invalid');
      const { epoch, records: [record] } = await readPrivateRecordSnapshot([{ table: 'handouts', key: handoutId }]);
      assertCurrent();
      if (epoch !== after) throw new Error(generationChanged);
      const effect = terminal.effects?.find(effect => effect.table === 'handouts' && effect.key === handoutId);
      if (!record.value || record.value.videoId !== terminal.input.videoId || effect && record.revision < effect.revision) throw new Error('handout_receipt_projection_unavailable');
    } else {
      const admissionEpoch = admissionProofs.get(lifetime)?.get(completed.id);
      if (terminal.effects !== undefined && admissionEpoch === after) {
        await verifyTaskEffects(terminal.effects, after, assertCurrent);
      } else {
        await verifyTaskScope(runtime, terminal, after, assertCurrent);
      }
    }
    observationSignal.throwIfAborted();
    assertCurrent();
    return terminal.result as T;
  } finally {
    observing = false; pending = undefined;
  }
}

type TaskReader = { read(request: RuntimeRead): Promise<RuntimeSnapshot> };

async function taskReadEpoch(runtime: TaskReader) {
  const { value } = await runtime.read({ kind: 'recordHead' });
  const head = value as Partial<RuntimeRecordHead> | null;
  if (typeof head?.epoch !== 'string' || !Number.isSafeInteger(head.version)) throw new Error('protocol_record_head');
  return head.epoch;
}

/** Only compare proven revisions, including tombstones. Observed views own
 * their in-memory refresh; this check never publishes a second copy. */
async function verifyTaskEffects(effects: NonNullable<RuntimeTask['effects']>, expectedEpoch: string, guard: () => void) {
  const byKey = new Map<string, typeof effects[number]>();
  for (const effect of effects) {
    const key = JSON.stringify([effect.table, effect.key]);
    if ((byKey.get(key)?.revision ?? -1) < effect.revision) byKey.set(key, effect);
  }
  const versions = [...byKey.values()];
  for (let offset = 0; offset < versions.length; offset += 100) {
    guard();
    const batch = versions.slice(offset, offset + 100);
    const { epoch, records } = await readPrivateRecordSnapshot(batch.map(({ table, key }) => ({ table: table as ProjectionTable, key })));
    guard();
    if (epoch !== expectedEpoch) throw new Error(generationChanged);
    if (records.some((row, index) => row.revision < batch[index].revision)) throw new Error('task_effects_projection_unavailable');
  }
}

/** Missing/overflow receipts only name a finite output scope; they never
 * authorize an account feed. Read the scope without persisting it. */
async function verifyTaskScope(runtime: TaskReader, task: RuntimeTask, expectedEpoch: string, guard: () => void) {
  const input = task.input;
  const courseId = typeof input.videoId === 'string' ? input.videoId : typeof input.materialId === 'string' ? input.materialId
    : task.resource.startsWith('course:') ? task.resource.slice(7) : undefined;
  const sessionId = typeof input.sessionId === 'number' ? input.sessionId : task.resource.startsWith('session:') ? Number(task.resource.slice(8)) : undefined;
  const checkKeys = async (keys: Parameters<typeof readPrivateRecordSnapshot>[0]) => {
    const { epoch } = await readPrivateRecordSnapshot(keys);
    guard();
    if (epoch !== expectedEpoch) throw new Error(generationChanged);
  };
  if ((task.kind === 'chat' || task.kind === 'qa') && typeof sessionId === 'number' && Number.isSafeInteger(sessionId)) {
    await runtime.read({ kind: 'session', sessionId }); // Latest window, not full message history.
    const epoch = await taskReadEpoch(runtime);
    guard();
    if (epoch !== expectedEpoch) throw new Error(generationChanged);
    return;
  }
  const scopes = { transcribe: ['segments', 'subtitleTracks'], handout: ['handouts', 'frames'], cards: ['cards'], comments: ['comments'], danmaku: ['danmakus'], material: ['materialBlocks'] } as const;
  if (courseId && Object.hasOwn(scopes, task.kind)) {
    await checkKeys([{ table: 'videos', key: courseId }]);
    for (const table of scopes[task.kind as keyof typeof scopes]) {
      const { epoch } = await readCollection(runtime, table, courseId, guard);
      if (epoch !== expectedEpoch) throw new Error(generationChanged);
    }
    return;
  }
  if (courseId && task.kind === 'cover') return checkKeys([{ table: 'videos', key: courseId }, { table: 'covers', key: courseId }]);
  // These compute-only tasks do not commit business records. Persist handout
  // editing is handled above, never inferred from a missing result key.
  if (task.kind === 'modelOnce' || task.kind === 'artifactEdit' || task.kind === 'handoutEdit' && input.action !== 'persist') return;
  throw new Error(`task_scope_refresh_unavailable:${task.kind}`);
}

/** Progress cannot authorize an iframe: confirm its owning message on the Host. */
export async function syncTaskWidgets(progress: CloudTask['progress']): Promise<boolean> {
  const widgets = progress?.widgets as WidgetPayload[] | undefined;
  if (!Array.isArray(widgets) || !widgets.length) return true;
  if (typeof progress?.rowId !== 'number') return false;
  return taskWidgetsMatch(widgets, await readPrivateRecord<ChatRow>('chats', progress.rowId));
}

function taskWidgetsMatch(widgets: WidgetPayload[], row: ChatRow | undefined) {
  const published = row ? messageWidgets(row) : [];
  return widgets.every(widget => published.some(item => item.id === widget.id && item.html === widget.html));
}

/** A terminal progress frame may precede its owner row. Watch just that key. */
async function waitTaskWidgetOwner(progress: CloudTask['progress'], signal: AbortSignal): Promise<void> {
  const widgets = progress?.widgets as WidgetPayload[] | undefined;
  if (Array.isArray(widgets) && typeof progress?.rowId === 'number' &&
    await waitPrivateRecord<ChatRow>('chats', progress.rowId, row => taskWidgetsMatch(widgets, row), signal)) return;
  throw new Error('widget_owner_unavailable');
}
export async function cancelResourceTasks(resource: string, kind?: CloudTaskKind, dispatch?: () => boolean) {
  const lifetime = accountLifetime(cloud.userId);
  const canDispatch = dispatch ?? captureExitDispatch(lifetime);
  if (!canDispatch()) throw new Error('client_exit_review_open');
  const { tasks } = await cloudRequest<{ tasks: CloudTask[] }>('/tasks', { signal: lifetime.signal });
  lifetime.assertCurrent();
  if (!canDispatch()) throw new Error('client_exit_review_open');
  await Promise.all(tasks.filter(t => t.resource === resource && (!kind || t.kind === kind) && taskOccupiesResource(t.status)).map(t => cancelCloudTask(t.id)));
}

export async function cancelCloudTask(id: string) {
  const lifetime = accountLifetime(cloud.userId);
  if (!captureExitDispatch(lifetime)()) throw new Error('client_exit_review_open');
  return cloudRequest(`/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST', signal: lifetime.signal, headers: { 'x-wangke-data-epoch': dataGeneration(lifetime) } });
}

export async function commandChatTask(sessionId: number | null, action: string, value?: unknown, taskId?: string): Promise<boolean> {
  const lifetime = accountLifetime(cloud.userId);
  const canDispatch = captureExitDispatch(lifetime);
  if (!canDispatch()) throw new Error('client_exit_review_open');
  const { tasks } = await cloudRequest<{ tasks: CloudTask[] }>('/tasks', { signal: lifetime.signal });
  lifetime.assertCurrent();
  if (!canDispatch()) throw new Error('client_exit_review_open');
  const task = tasks.find(t => (!taskId || t.id === taskId) && t.resource === `session:${sessionId}` && taskAcceptsAnswer(t.status));
  if (!task) return false;
  await cloudRequest(`/tasks/${task.id}/commands`, { method: 'POST', signal: lifetime.signal, headers: { 'x-wangke-data-epoch': dataGeneration(lifetime) }, body: JSON.stringify({ action, value, nonce: crypto.randomUUID() }) });
  return true;
}
