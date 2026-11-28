import crypto from 'node:crypto';
import { assembleRuntimeDomains, type RuntimeChange } from './runtime-domains.js';
import fs from 'node:fs';
import path from 'node:path';
import type { SavePluginLayout, SystemDocument } from '@wangke/contracts/system';
import { PLUGIN_LAYOUT_PATH } from '@wangke/contracts/plugins';
import type { Context } from '@deepseek-ai/cordis';
import { RemoteError, type PeerScope } from '@deepseek-ai/dsh-typert-protocol';
import { TYPERT_REMOTE } from '@wangke/remote-artifacts';
import type { RuntimeAuthorization, RuntimeDomain } from '@wangke/remote-host';
import { sql, sqlFixed, sqlVariant } from '../storage/sql.js';
import { cloudTaskRowSchema, expectRow, sessionMarkerRowSchema, type CloudTaskRow, type SessionMarkerRow } from '../storage/row-schema.js';
import type { ResourceFiles } from '../projects/resources.js';
import type { ResourceCommand } from '@wangke/contracts/resources';
import { executeResourceCommand } from './resources.js';
import { readResourceReceipt, resourceFailure, throwResourceFailure } from './resource-workflows.js';
import type { RuntimeRead, RuntimeSnapshot, RuntimeCommand, RuntimeJson, RuntimeFrame, RuntimeTaskFrame, RuntimeTasksFrame, RuntimeReceipt, BotJournalFrame } from '@wangke/contracts/client-runtime';
import { diffRuntime } from '@wangke/contracts/runtime-projection';
import type { DatabaseStore } from '../storage/database.js';
import type { PluginService } from '../plugins/service.js';
import { taskDto, listOwnerTasks } from '../cloud/tasks.js';
import { CloudRecords, CloudConflict } from '../cloud/records.js';
import type { RuntimeRecordsPage, RuntimeRecordsCommit, RuntimeRecordsReceipt } from '@wangke/contracts/client-runtime';
import type { RuntimeSessionFrame, RuntimeSessionProjection } from '@wangke/contracts/client-runtime';
import type { SessionJournalRequest, SessionJournalFrame } from '@wangke/contracts/client-runtime';
import type { RuntimeTaskSubmit, RuntimeTask } from '@wangke/contracts/client-runtime';
import type { RuntimeTaskAdmission } from '@wangke/contracts/client-runtime';
import type { PreferencesCommand, PreferencesProjection } from '@wangke/contracts/client-runtime';
import { applyPreferences } from './preferences.js';
import type { RuntimeFileIntent, RuntimeFileIntentsFrame } from '@wangke/contracts/client-runtime';
import type { FileIntent, FileIntentFence } from '../storage/system-files.js';
import { SystemMaterials } from '../storage/system-materials.js';
import type { ClientLearningCommand } from '@wangke/contracts/client-runtime';
import { clientLearningMutations } from './client-learning.js';
import { cleanupBotJournal } from './journal-retention.js';
import { TaskDelegationService } from '../cloud/delegation.js';
import { CloudConfiguration } from '../cloud/config.js';
import { RecordProjections, readRecordsEpoch, recordsEpoch } from './record-projections.js';
import { sessionRow, sessionRowSql } from './session-row.js';
import type { DelegationCommand } from '@wangke/contracts/client-runtime';

/** `sessionRowSql` 是固定表达式;以 sqlVariant 片段身份参与 sql 模板 —— 它含成对的
 * 字符串字面量引号,sqlKeyword 会误判为注入(那套检查假设输入是纯关键字)。 */
const sessionRowSqlText = sqlVariant(sessionRowSql, 0);

import type {} from './errors.js';

type Change = RuntimeChange;
interface Observer { owner: string; request: RuntimeRead; wake(): void }
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value);
};

/** Existing plugin authorization is executed on every baseline, update and command. */
export class ClientRuntimeDomain implements RuntimeDomain {
  async delegation(owner: string, command: DelegationCommand, auth: RuntimeAuthorization): Promise<RuntimeJson> {
    try {
      if (!this.configuration) throw new Error('delegation_unavailable');
      const service = new TaskDelegationService(this.store, this.configuration);
      if (command.action === 'read' || command.action === 'models' || command.action === 'bot.read' || command.action === 'session.read') {
        return this.store.db.transaction(() => service.command(owner, command))();
      }
      const fence = this.writeFence(owner, auth);
      return this.store.db.transaction(() => {
        fence.assertActive();
        const result = service.command(owner, command);
        fence.assertActive();
        return result;
      }).immediate();
    }
    catch (error) { throw this.failure(error); }
  }
  private readonly observers = new Set<Observer>();
  private readonly journals = new Set<{ owner: string; thread: string; wake(): void }>();
  private readonly peers = new WeakMap<PeerScope, { identity(): string | undefined; account?: string; epoch?: string }>();
  private readonly inflight = new Map<string, Promise<RuntimeJson>>();
  private readonly timer: ReturnType<typeof setInterval>;
  private cursor: number;
  private retainedAt = 0;
  private headEpoch?: string;
  private readonly fileWatcher?: fs.FSWatcher;
  private fileWake?: ReturnType<typeof setTimeout>;
  private readonly domains: ReturnType<typeof assembleRuntimeDomains>;
  constructor(private readonly store: DatabaseStore, private readonly plugins: PluginService,
    private readonly submit?: (owner: string, request: RuntimeTaskSubmit) => unknown,
    private readonly resources?: ResourceFiles,
     private readonly configuration?: CloudConfiguration) {
    this.domains = assembleRuntimeDomains({ store, plugins, resources, canonical,
      recordsPage: (owner, after) => this.recordsPage(owner, after),
      sessionProjection: (owner, request) => this.sessionProjection(owner, request) });
    this.cursor = this.revision();
    // Task progress is persisted about every 100 ms. A second 100 ms gate here
    // made the browser see 100–200 ms gaps; an idle pump is one indexed read.
    this.timer = setInterval(() => this.pump(), 25);
    this.timer.unref();
    if (resources) {
      // Files remain authoritative even when changed by a local sandbox/tool.
      // This watches identities only: every awakened read reruns authorization
      // and the safe filesystem walker. No browser polling or file payload bus.
      this.fileWatcher = fs.watch(resources.projects.files.root, { recursive: true }, () => {
        if (this.fileWake) return;
        this.fileWake = setTimeout(() => {
          this.fileWake = undefined;
          const affected = [...this.observers].filter(observer => ['resources', 'catalog'].includes(observer.request.kind));
          this.store.transaction(() => {
            for (const owner of new Set(affected.map(observer => observer.owner))) {
              this.store.db.prepare("INSERT INTO client_changes(owner_id,domain,entity) VALUES(?,'resources','filesystem')").run(owner);
            }
          });
          for (const observer of affected) observer.wake();
        }, 50);
        this.fileWake.unref();
      });
      this.fileWatcher.unref();
      this.fileWatcher.on('error', error => console.error('resource_filesystem_watch_failed', error));
    }
  }
  admit(peer: PeerScope, identity: () => string | undefined, account?: string, epoch?: string) { this.peers.set(peer, { identity, account, epoch }); }
  owner(ctx: Context): string {
    const peer = ctx.invocation?.peer;
    const owner = peer && !peer.signal.aborted && this.peers.get(peer)?.identity();
    if (!owner) throw new RemoteError('client/unauthenticated', 'Authentication expired', {});
    return owner;
  }
  authorization(ctx: Context): RuntimeAuthorization {
    const owner = this.owner(ctx), invocation = ctx.invocation!;
    const { account, epoch } = this.peers.get(invocation.peer)!;
    return { account, epoch, assertActive: () => {
      if (invocation.signal.aborted || this.owner(ctx) !== owner) throw new RemoteError('client/unauthenticated', 'Authentication expired', {});
    } };
  }
  private writeFence(owner: string, auth: RuntimeAuthorization): FileIntentFence {
    const { account, epoch } = auth;
    const assertActive = () => {
      auth.assertActive();
      if (account !== owner) throw new RemoteError('client/forbidden', 'Remote write account mismatch', {});
      if (!epoch || epoch !== readRecordsEpoch(this.store)) {
        throw new RemoteError('client/domain', 'records_generation_changed', { code: 'records_generation_changed' });
      }
    };
    assertActive();
    return { epoch: epoch!, assertActive };
  }
  private revision() { return (this.store.db.prepare('SELECT COALESCE(MAX(revision),0) AS n FROM client_changes').get() as { n: number }).n; }
  private matches(request: RuntimeRead, change: Change): boolean {
    return this.domains.matches(request, change);
  }
  private pump() {
    try {
      if ([...this.observers].some(observer => observer.request.kind === 'recordHead')) {
        const epoch = recordsEpoch(this.store);
        if (this.headEpoch !== undefined && this.headEpoch !== epoch) {
          // A restore/reset may rewind revisions. Replace all active baselines;
          // comparing numeric revisions from different epochs is invalid.
          this.cursor = this.revision();
          for (const observer of this.observers) observer.wake();
        }
        this.headEpoch = epoch;
      }
      const now = Date.now();
      if (now - this.retainedAt >= 60000) {
        // Invalidation rows have no replay payload. A missing invalidation range
        // always rebuilds active snapshot baselines; Bot journal data is untouched.
        this.store.db.prepare('DELETE FROM client_changes WHERE revision <= ?').run(Math.max(0, this.revision() - 100000));
        this.store.transaction(() => {
          this.store.db.prepare('UPDATE client_session_cursors SET floor=MAX(floor,cursor-10000)').run();
          this.store.db.prepare(`DELETE FROM client_session_events WHERE cursor <= (SELECT floor FROM client_session_cursors c
            WHERE c.owner_id=client_session_events.owner_id AND c.session_id=client_session_events.session_id)`).run();
        });
        // The Bot journal is replay bandwidth, not storage. Advancing floors keeps
        // reconnect replay bounded; stale cursors resync from the messages table.
        cleanupBotJournal(this.store, new Set([...this.journals].map(observer => observer.thread)));
        this.retainedAt = now;
      }
      const changes = this.store.db.prepare('SELECT * FROM client_changes WHERE revision>? ORDER BY revision LIMIT 512').all(this.cursor) as Change[];
      if (!changes.length) return;
      const gap = changes[0].revision > this.cursor + 1;
      this.cursor = changes.at(-1)!.revision;
      for (const observer of this.observers) if (gap || changes.some(change => change.owner_id === observer.owner && this.matches(observer.request, change))) observer.wake();
      for (const observer of this.journals) if (gap || changes.some(change => change.owner_id === observer.owner && (change.domain === 'threads' && change.entity === observer.thread || change.domain === 'message_events' && change.entity === observer.thread))) observer.wake();
    } catch { for (const observer of [...this.observers, ...this.journals]) observer.wake(); }
  }
  async read(owner: string, request: RuntimeRead): Promise<RuntimeSnapshot> {
    try {
      // Capture before reading: a concurrent async result may only cause a redundant
      // replacement, never skip a committed change. watch attaches before this call.
      const revision = this.revision();
      const value = await this.domains.read(owner, request);
      // Domains may return optional undefined members; wire JSON omits them exactly as HTTP did.
      return TYPERT_REMOTE.methods['clientRuntime/read'].result.create().parse({ type: 'snapshot', revision, value: JSON.parse(JSON.stringify(value)) });
    } catch (error) { throw this.failure(error); }
  }
  async *watch(owner: string, request: RuntimeRead, signal: AbortSignal): AsyncIterable<RuntimeFrame> {
    if (this.observers.size >= 512) throw new RemoteError('client/domain', 'Subscription quota exceeded', { code: 'subscription_limit' });
    if (request.kind === 'recordHead' && this.headEpoch === undefined) this.headEpoch = recordsEpoch(this.store);
    let pending = true, resume: (() => void) | undefined;
    const wake = () => { pending = true; resume?.(); resume = undefined; };
    const observer = { owner, request, wake };
    this.observers.add(observer);
    signal.addEventListener('abort', wake, { once: true });
    let previous: RuntimeSnapshot | undefined;
    let directoryWatcher: fs.FSWatcher | undefined;
    try {
      let watchedProject = request.kind === 'resources' ? request.projectId : undefined;
      if (this.resources && request.kind === 'courseDocument') watchedProject = this.resources.course(owner, request.courseId).project_id;
      if (this.resources && watchedProject) {
        this.resources.projects.get(owner, watchedProject);
        // Darwin's recursive root watcher can coalesce a newly created project
        // directory before it starts observing its children. Pin an active
        // directory watcher before publishing its first baseline as well.
        // Watch the displayed directory directly. Darwin's recursive FSEvents
        // stream can coalesce adjacent child creations/edits; a non-recursive
        // directory watch also avoids waking this view for unrelated subtrees.
        const displayedPath = request.kind === 'resources' ? request.path : '';
        this.resources.projects.files.list(watchedProject, displayedPath);
        directoryWatcher = fs.watch(path.join(this.resources.projects.files.root, watchedProject, displayedPath), { recursive: request.kind !== 'resources' }, () => {
          this.store.db.prepare("INSERT INTO client_changes(owner_id,domain,entity) VALUES(?,'resources','filesystem')").run(owner);
          wake();
        });
        directoryWatcher.unref();
        directoryWatcher.on('error', error => console.error('resource_directory_watch_failed', error));
      }
      if (request.kind === 'systemDocument' || request.kind === 'systemDirectory') {
        // The authorized read creates/validates the owner's safe system tree.
        if (request.kind === 'systemDocument') new SystemMaterials(this.store).read(owner, request.path);
        else new SystemMaterials(this.store).list(owner, request.path, request.offset, request.query);
        const account = crypto.createHash('sha256').update(owner).digest('hex');
        directoryWatcher = fs.watch(path.join(this.store.systemFiles.root, account), { recursive: true }, () => {
          this.store.db.prepare("INSERT INTO client_changes(owner_id,domain,entity) VALUES(?,'systemDocument',?)").run(owner, request.path);
          wake();
        });
        directoryWatcher.unref();
        directoryWatcher.on('error', error => console.error('system_document_watch_failed', error));
      }
      if (request.kind === 'skillIndex') {
        // Discovery must observe authoritative package edits even when no global
        // records/system-directory stream is retained by the browser.
        this.store.skillRecords.sync(owner);
        directoryWatcher = fs.watch(this.store.systemSkills.directory(owner), { recursive: true }, () => {
          this.store.db.prepare("INSERT INTO client_changes(owner_id,domain,entity) VALUES(?,'system_file_entries','/system/skills/')").run(owner);
          wake();
        });
        directoryWatcher.unref();
        directoryWatcher.on('error', error => console.error('skill_directory_watch_failed', error));
      }
      while (!signal.aborted) {
        if (!pending) await new Promise<void>(resolve => { resume = resolve; });
        if (signal.aborted) break;
        pending = false;
        // Snapshot invalidations coalesce into one bounded flag. No persistent
        // journal frame is discarded: journal domains use their own durable log.
        const next = await this.observedRead(owner, request, signal);
        if (!next || signal.aborted) break;
        if (!previous) yield next;
        else {
          const changes = diffRuntime(previous.value, next.value);
          const epochChanged = request.kind === 'recordHead' && (previous.value as { epoch?: string }).epoch !== (next.value as { epoch?: string }).epoch;
          if (epochChanged) yield next;
          else if (next.revision > previous.revision) yield { type: 'delta', baseRevision: previous.revision, revision: next.revision, changes };
          // A filesystem/provider change can become visible without a matching
          // revision bump. Dropping it here made the client stale forever; a
          // delta cannot carry it (revision must advance), so replace instead.
          else if (changes.length) yield { type: 'snapshot', revision: previous.revision, value: next.value };
        }
        previous = next;
      }
    } finally { directoryWatcher?.close(); this.observers.delete(observer); signal.removeEventListener('abort', wake); }
  }
  private observedRead(owner: string, request: RuntimeRead, signal: AbortSignal): Promise<RuntimeSnapshot | undefined> {
    if (signal.aborted) return Promise.resolve(undefined);
    // A provider may never settle. Cancelling its observation must still remove
    // the stream/observer promptly, and a later rejection must remain handled.
    return new Promise((resolve, reject) => {
      const abort = () => { signal.removeEventListener('abort', abort); resolve(undefined); };
      signal.addEventListener('abort', abort, { once: true });
      void this.read(owner, request).then(value => {
        signal.removeEventListener('abort', abort);
        resolve(signal.aborted ? undefined : value);
      }, error => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) resolve(undefined); else reject(error);
      });
    });
  }
  async command(owner: string, request: RuntimeCommand, auth: RuntimeAuthorization): Promise<RuntimeJson> {
    const fence = this.writeFence(owner, auth), admit = fence.assertActive;
    if (!/^[a-zA-Z0-9_-]{16,100}$/.test(request.operationId) || request.operationId.startsWith('resource-')) throw new RemoteError('gateway/bad-request', 'Invalid plugin operation id', {});
    const digest = crypto.createHash('sha256').update(canonical({ kind: 'plugin', epoch: fence.epoch, ...request })).digest('hex');
    const key = `${owner}:${request.operationId}:${fence.epoch}`;
    const old = this.store.db.prepare('SELECT * FROM client_commands WHERE owner_id=? AND operation_id=?').get(owner, request.operationId) as { digest: string; status: string; result: string; error: string } | undefined;
    if (old && old.digest !== digest) return Promise.reject(new RemoteError('client/conflict', 'Operation id reused with different content', {}));
    if (old?.status === 'completed') {
      admit();
      const receipt = this.commandReceipt(owner, request.operationId);
      if (receipt.status === 'completed') return receipt.value;
      throw new RemoteError('client/uncertain', 'File intent requires reconciliation; the handler will not be repeated', {});
    }
    if (old?.status === 'failed') return Promise.reject(new RemoteError('client/domain', 'Previous command failed', { code: old.error }));
    const flight = this.inflight.get(key);
    if (flight) { const value = await flight; admit(); return value; }
    if (old) return Promise.reject(new RemoteError('client/uncertain', 'Command outcome requires reconciliation; it will not be repeated', {}));
    const run = this.store.systemFiles.withOperation(owner, request.operationId, async () => {
      this.store.db.transaction(() => {
        admit();
        this.store.db.prepare("INSERT INTO client_commands(owner_id,operation_id,digest,status) VALUES(?,?,?,'pending')").run(owner, request.operationId, digest);
      }).immediate();
      let dispatched = false;
      let committed = false;
      try {
        const invoke = request.target === 'action'
          ? this.plugins.prepareNamedInvocation(owner, request.pluginId, request.instanceId, request.revision, request.method, request.args, admit)
          : this.plugins.prepareInvocation(owner, request.pluginId, request.instanceId, request.revision, request.method, request.args, admit);
        admit();
        dispatched = true;
        if (invoke.atomic === 'sqlite') {
          let value: RuntimeJson = null;
          try {
            this.store.db.transaction(() => {
              admit();
              const result = invoke();
              if (result && typeof (result as { then?: unknown }).then === 'function') throw new Error('atomic_handler_must_be_synchronous');
              value = TYPERT_REMOTE.methods['clientRuntime/command'].result.create().parse(JSON.parse(JSON.stringify(result ?? null)));
              admit();
              this.publishCommand(owner, request.operationId, digest, value);
            }).immediate();
            committed = true;
          } catch (error) { dispatched = false; throw error; }
          // The SQL result and conditional filesystem intents are durable together.
          // Never pretend the following fsync is part of SQLite's atomic commit.
          this.store.systemFiles.flush({ owner, id: request.operationId }, fence);
          return value;
        }
        const result = await invoke();
        const value = TYPERT_REMOTE.methods['clientRuntime/command'].result.create().parse(JSON.parse(JSON.stringify(result ?? null)));
        this.store.db.transaction(() => {
          admit();
          this.publishCommand(owner, request.operationId, digest, value);
        }).immediate();
        committed = true;
        this.store.systemFiles.flush({ owner, id: request.operationId }, fence);
        return value;
      } catch (error) {
        const failure = this.failure(error);
        if (!committed) this.store.db.transaction(() => {
          // A stale continuation cannot update a receipt in a replacement dataset.
          admit();
          this.store.db.prepare("UPDATE client_commands SET status=?,error=? WHERE owner_id=? AND operation_id=? AND digest=? AND status='pending'").run(dispatched ? 'pending' : 'failed', failure instanceof RemoteError && 'code' in failure.details ? failure.details.code : 'command_failed', owner, request.operationId, digest);
        }).immediate();
        if (dispatched) throw new RemoteError('client/uncertain', 'Handler started but its outcome requires reconciliation; it will not be repeated', {});
        throw failure;
      }
    }, fence).finally(() => { this.inflight.delete(key); });
    this.inflight.set(key, run);
    const value = await run;
    admit();
    return value;
  }
  private publishCommand(owner: string, operationId: string, digest: string, value: RuntimeJson) {
    const saved = this.store.db.prepare("UPDATE client_commands SET status='completed',result=? WHERE owner_id=? AND operation_id=? AND digest=? AND status='pending'").run(JSON.stringify(value), owner, operationId, digest);
    if (!saved.changes) throw new RemoteError('client/uncertain', 'Command receipt changed before publication', {});
  }
  async receipt(owner: string, operationId: string): Promise<RuntimeReceipt> {
    if (this.resources && /^resource-[a-zA-Z0-9_-]{7,91}$/.test(operationId)) return readResourceReceipt(this.store, owner, operationId);
    return this.commandReceipt(owner, operationId);
  }
  private commandReceipt(owner: string, operationId: string): RuntimeReceipt {
    if (!/^[a-zA-Z0-9_-]{16,100}$/.test(operationId)) throw new RemoteError('gateway/bad-request', 'Invalid operation id', {});
    const row = this.store.db.prepare('SELECT status,result,error FROM client_commands WHERE owner_id=? AND operation_id=?').get(owner, operationId) as { status: string; result: string; error: string } | undefined;
    if (!row) return { status: 'missing' };
    if (row.status === 'completed') {
      const outcome = this.store.systemFiles.operationOutcome(owner, operationId);
      if (outcome === 'discarded') return { status: 'failed', code: 'file_intent_discarded' };
      if (outcome !== 'applied') return { status: 'uncertain', code: `file_intent_${outcome}` };
      return { status: 'completed', value: JSON.parse(row.result) };
    }
    if (row.status === 'failed') return { status: 'failed', code: row.error };
    const epoch = readRecordsEpoch(this.store);
    if (!this.inflight.has(`${owner}:${operationId}:${epoch}`)) return { status: 'uncertain', code: row.error || 'interrupted' };
    return { status: 'pending' };
  }
  private fileIntentDto(intent: FileIntent): RuntimeFileIntent {
    return { id: intent.id, path: intent.path, content: intent.content, expected: intent.expected, observed: intent.observed, current: this.store.systemFiles.current(intent.owner_id, intent.path),
      status: intent.status, createdAt: intent.created_at, completedAt: intent.completed_at, successorId: intent.successor_id };
  }
  async fileIntent(owner: string, id: string): Promise<RuntimeFileIntent | null> {
    if (!/^[a-zA-Z0-9_-]{16,100}$/.test(id)) throw new RemoteError('gateway/bad-request', 'Invalid intent id', {});
    const intent = this.store.systemFiles.receipt(owner, id);
    return intent ? this.fileIntentDto(intent) : null;
  }
  async *watchFileIntents(owner: string, signal: AbortSignal): AsyncIterable<RuntimeFileIntentsFrame> {
    const codec = TYPERT_REMOTE.methods['clientRuntime/watchFileIntents'].result.create();
    for await (const frame of this.watch(owner, { kind: 'fileIntents' }, signal)) yield codec.parse(frame);
  }
  async resolveFileIntent(owner: string, id: string, observed: string | null, action: 'retry' | 'discard', auth: RuntimeAuthorization): Promise<RuntimeFileIntent> {
    const fence = this.writeFence(owner, auth);
    if (!/^[a-zA-Z0-9_-]{16,100}$/.test(id)) throw new RemoteError('gateway/bad-request', 'Invalid intent id', {});
    try {
      const receipt = this.store.systemFiles.resolve(owner, id, observed, action, fence);
      fence.assertActive();
      if (!receipt) throw new Error('system_file_intent_not_found');
      return this.fileIntentDto(receipt);
    } catch (error) { throw this.failure(error); }
  }
  async *watchBot(owner: string, thread: string, after: number, signal: AbortSignal): AsyncIterable<BotJournalFrame> {
    if (!Number.isSafeInteger(after) || after < 0 || !thread || thread.length > 200) throw new RemoteError('gateway/bad-request', 'Invalid journal cursor', {});
    if (this.journals.size >= 512) throw new RemoteError('client/domain', 'Subscription quota exceeded', { code: 'subscription_limit' });
    const authorized = () => {
      if (!this.store.db.prepare("SELECT 1 FROM threads WHERE id=? AND owner_id=? AND mode='bot'").get(thread, owner)) throw new RemoteError('client/forbidden', 'Thread unavailable', {});
    };
    authorized();
    let pending = true, resume: (() => void) | undefined, cursor = after;
    const wake = () => { pending = true; resume?.(); resume = undefined; };
    const observer = { owner, thread, wake };
    // Observe before replay: commits between the baseline read and stream open
    // remain in the durable log and commits during replay cannot lose a wakeup.
    this.journals.add(observer);
    signal.addEventListener('abort', wake, { once: true });
    const codec = TYPERT_REMOTE.methods['clientRuntime/watchBot'].result.create();
    try {
      const floor = (this.store.db.prepare('SELECT cursor FROM client_journal_floors WHERE owner_id=? AND thread_id=?').get(owner, thread) as { cursor: number } | undefined)?.cursor ?? 0;
      const latest = (this.store.db.prepare('SELECT COALESCE(MAX(event_id),0) AS cursor FROM message_events WHERE thread_id=?').get(thread) as { cursor: number }).cursor;
      if (after < floor || after > latest) {
        yield { type: 'event', cursor: after, event: { type: 'resync.required' } };
        return;
      }
      yield { type: 'ready', cursor };
      while (!signal.aborted) {
        if (!pending) await new Promise<void>(resolve => { resume = resolve; });
        if (signal.aborted) break;
        pending = false;
        authorized();
        const retained = (this.store.db.prepare('SELECT cursor FROM client_journal_floors WHERE owner_id=? AND thread_id=?').get(owner, thread) as { cursor: number } | undefined)?.cursor ?? 0;
        if (cursor < retained) { yield { type: 'event', cursor, event: { type: 'resync.required' } }; return; }
        const rows = this.store.db.prepare('SELECT event_id,type,payload FROM message_events WHERE thread_id=? AND event_id>? ORDER BY event_id LIMIT 64').all(thread, cursor) as { event_id: number; type: string; payload: string }[];
        // One bounded batch is retained while the mux consumer is backpressured.
        for (const row of rows) {
          if (signal.aborted) break;
          authorized();
          let payload = JSON.parse(row.payload);
          if (['message.accepted', 'message.updated', 'message.pending'].includes(row.type) && !('message' in payload)) payload = { message: payload };
          yield codec.parse({ type: 'event', cursor: row.event_id, event: { ...payload, type: row.type } });
          cursor = row.event_id;
        }
        if (rows.length === 64) pending = true;
      }
    } finally { this.journals.delete(observer); signal.removeEventListener('abort', wake); }
  }
  async *watchTask(owner: string, taskId: string, signal: AbortSignal): AsyncIterable<RuntimeTaskFrame> {
    const codec = TYPERT_REMOTE.methods['clientRuntime/watchTask'].result.create();
    for await (const frame of this.watch(owner, { kind: 'task', taskId }, signal)) yield codec.parse(frame);
  }
  async *watchTasks(owner: string, signal: AbortSignal): AsyncIterable<RuntimeTasksFrame> {
    const codec = TYPERT_REMOTE.methods['clientRuntime/watchTasks'].result.create();
    for await (const frame of this.watch(owner, { kind: 'tasks' }, signal)) yield codec.parse(frame);
  }
  async recordsPage(owner: string, after: number): Promise<RuntimeRecordsPage> {
    if (!Number.isSafeInteger(after) || after < 0) throw new RemoteError('gateway/bad-request', 'Invalid records cursor', {});
    // Record pages never run project migration, attachment installation or
    // workspace cleanup. A busy file must not gate login or record feeds.
    const records = new CloudRecords(this.store).list(owner, after);
    const highWater = (this.store.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='cloud_records'").get() as { seq: number } | undefined)?.seq ?? 0;
    return TYPERT_REMOTE.methods['clientRuntime/recordsPage'].result.create().parse({ records, cursor: records.at(-1)?.revision ?? Math.min(after, highWater), more: records.length === 200,
      epoch: this.recordsEpoch, highWater, reset: after > highWater });
  }
  // A process restart is not a data-generation change. Persist the incarnation
  // with the database; resetData removes it and future-cursor still detects rollback.
  private get recordsEpoch() {
    return recordsEpoch(this.store);
  }
  async submitTask(owner: string, request: RuntimeTaskSubmit): Promise<RuntimeTask> {
    this.assertRecordsGeneration(request.epoch);
    if (!this.submit) throw new Error('task_admission_unavailable');
    let submitted = false;
    try {
      const task = this.submit(owner, request);
      submitted = true;
      return TYPERT_REMOTE.methods['clientRuntime/submitTask'].result.create().parse(task);
    }
    catch (error) {
      if (error instanceof Error && error.message === 'task_nonce_conflict') throw new RemoteError('client/conflict', 'Task operation id reused with different content', {});
      // Only a synchronous admission failure with no durable task is a known
      // rejection. Encoding a committed result can fail too; that stays uncertain.
      const rejected = !submitted && !this.store.db.prepare('SELECT 1 FROM cloud_tasks WHERE owner_id=? AND nonce=?').get(owner, request.operationId);
      throw this.failure(error, rejected);
    }
  }
  async taskAdmission(owner: string, operationId: string): Promise<RuntimeTaskAdmission> {
    if (!operationId || operationId.length > 100) throw new RemoteError('gateway/bad-request', 'Invalid task operation id', {});
    const row = expectRow<CloudTaskRow>(cloudTaskRowSchema, this.store.db.prepare('SELECT * FROM cloud_tasks WHERE owner_id=? AND nonce=?').get(owner, operationId), 'cloud_task_row_invalid');
    return TYPERT_REMOTE.methods['clientRuntime/taskAdmission'].result.create().parse(row ? { status: 'accepted', task: taskDto(row) } : { status: 'missing' });
  }
  private sessionMetadata(owner: string, sessionId: number) {
    const session = this.requireSession(owner, sessionId);
    return { session, tasks: listOwnerTasks(this.store, owner, 'session', sessionId)
      .map(task => TYPERT_REMOTE.methods['clientRuntime/submitTask'].result.create().parse(task)) };
  }
  private requireSession(owner: string, sessionId: number) {
    const session = new CloudRecords(this.store).get(owner, 'chatSessions', sessionId);
    if (!session) throw new Error('session_not_found');
    return session;
  }
  private sessionProjection(owner: string, request: Extract<RuntimeRead, { kind: 'session' }>): RuntimeSessionProjection {
    if (!Number.isSafeInteger(request.sessionId) || request.sessionId <= 0 || request.before && request.after) throw new Error('invalid_session');
    const metadata = this.sessionMetadata(owner, request.sessionId);
    const marker = request.before ?? request.after;
    if (marker && (!Number.isSafeInteger(marker.id) || !Number.isFinite(marker.createdAt))) throw new Error('invalid_session_cursor');
    const comparison = request.before ? '<' : '>=';
    // 游标里没带 role(老客户端)时回查记录本身;查不到或字段不是字符串就按缺省处理。
    const markerRow = marker && !marker.role ? expectRow<SessionMarkerRow>(sessionMarkerRowSchema, this.store.db.prepare(`SELECT json_extract(value,'$.role') AS role FROM cloud_records
      WHERE owner_id=? AND table_name='chats' AND record_key=? AND json_extract(value,'$.sessionId')=?`)
      .get(owner, JSON.stringify(marker.id), request.sessionId), 'chat_record_row_invalid') : undefined;
    const markerRole = marker?.role ?? markerRow?.role ?? undefined;
    const roleOrder = "CASE WHEN json_extract(value,'$.role')='user' THEN 0 ELSE 1 END";
    // 键集条件只在带游标时出现;比较运算符来自 request.before 的布尔值,不是任意文本。
    // 列名表达式与排序片段都是固定文本,值(createdAt/role 序/id/limit)全部走绑定。
    const select = sqlFixed(`SELECT ${sessionRowSql} AS value FROM cloud_records WHERE owner_id=? AND table_name='chats'
      AND json_extract(value,'$.sessionId')=?`, 2, [
      ...(marker ? [sqlVariant(`AND (json_extract(value,'$.createdAt'),${roleOrder},json_extract(value,'$.id')) ${comparison} (?,?,?)`, 3)] : []),
      sqlVariant(`ORDER BY json_extract(value,'$.createdAt') DESC,${roleOrder} DESC,json_extract(value,'$.id') DESC LIMIT ?`, 1),
    ]);
    const rows = this.store.db.prepare(select.sql)
      .all(owner, request.sessionId, ...(marker ? [marker.createdAt, markerRole === 'user' ? 0 : 1, marker.id] : []), request.after ? 501 : 41) as { value: string }[];
    if (request.after && rows.length > 500) throw new Error('session_window_limit');
    const hasOlder = !request.after && rows.length > 40;
    return { ...metadata, rows: rows.slice(0, request.after ? 500 : 40).reverse().map(row => sessionRow(JSON.parse(row.value))), hasOlder };
  }
  async *watchSession(owner: string, request: Extract<RuntimeRead, { kind: 'session' }>, signal: AbortSignal): AsyncIterable<RuntimeSessionFrame> {
    const codec = TYPERT_REMOTE.methods['clientRuntime/watchSession'].result.create();
    for await (const frame of this.watch(owner, request, signal)) yield codec.parse(frame);
  }
  async *watchSessionJournal(owner: string, request: SessionJournalRequest, signal: AbortSignal): AsyncIterable<SessionJournalFrame> {
    if (!Number.isSafeInteger(request.sessionId) || request.sessionId <= 0
      || request.after !== undefined && (!Number.isSafeInteger(request.after) || request.after < 0)) throw new Error('invalid_session_cursor');
    if (this.observers.size >= 512) throw new Error('subscription_limit');
    const codec = TYPERT_REMOTE.methods['clientRuntime/watchSessionJournal'].result.create();
    let pending = true, resume: (() => void) | undefined, cursor = request.after;
    const wake = () => { pending = true; resume?.(); resume = undefined; };
    const observer = { owner, request: { kind: 'session' as const, sessionId: request.sessionId }, wake };
    this.observers.add(observer);
    signal.addEventListener('abort', wake, { once: true });
    try {
      while (!signal.aborted) {
        if (!pending) await new Promise<void>(resolve => { resume = resolve; });
        if (signal.aborted) break;
        pending = false;
        // Everything before the first yield is synchronous SQLite I/O. Attach
        // before capture; writes during chunk delivery are replayed after it.
        const { session, tasks, hasOlder, latest, floor, batch, gap, rows } = this.store.db.transaction(() => {
          // Only a new baseline needs the latest message window. Incremental wakes
          // reauthorize and read metadata/events, not the same forty bodies again.
          const initial = cursor === undefined ? this.sessionProjection(owner, { kind: 'session', sessionId: request.sessionId }) : undefined;
          const metadata = initial ?? this.sessionMetadata(owner, request.sessionId);
          const head = this.store.db.prepare('SELECT cursor,floor FROM client_session_cursors WHERE owner_id=? AND session_id=?')
            .get(owner, request.sessionId) as { cursor: number; floor: number } | undefined;
          const latest = head?.cursor ?? 0, floor = head?.floor ?? 0;
          const batch = cursor === undefined ? [] : this.store.db.prepare(sql`SELECT cursor,row_id,${sessionRowSqlText} AS value FROM client_session_events
            WHERE owner_id=? AND session_id=? AND cursor>? ORDER BY cursor LIMIT 64`.sql).all(owner, request.sessionId, cursor) as { cursor: number; row_id: number; value: string | null }[];
          const gap = cursor !== undefined && (cursor < floor || cursor > latest
            || cursor < latest && (!batch.length || batch[0].cursor !== cursor + 1)
            || batch.some((event, index) => event.cursor !== cursor! + index + 1));
          // First paint stays paged. A lost range explicitly repairs the entire
          // loaded timeline, never silently replaces it with forty latest rows.
          const rows = gap ? (this.store.db.prepare(sql`SELECT ${sessionRowSqlText} AS value FROM cloud_records WHERE owner_id=? AND table_name='chats'
            AND json_extract(value,'$.sessionId')=? ORDER BY json_extract(value,'$.createdAt'),
              CASE WHEN json_extract(value,'$.role')='user' THEN 0 ELSE 1 END,json_extract(value,'$.id')`.sql)
            .all(owner, request.sessionId) as { value: string }[]).map(row => sessionRow(JSON.parse(row.value))) : initial?.rows ?? [];
          return { ...metadata, hasOlder: initial?.hasOlder ?? false, latest, floor, batch, gap, rows };
        })();
        if (cursor === undefined || gap) {
          if (gap) yield { type: 'resync-required', cursor: latest, reason: cursor! < floor ? 'cursor-expired' : 'journal-gap' };
          yield codec.parse({ type: 'baseline', cursor: latest, session, tasks, hasOlder: gap ? false : hasOlder });
          for (let index = 0; index < rows.length && !signal.aborted; index += 64) {
            this.requireSession(owner, request.sessionId);
            yield codec.parse({ type: 'rows', cursor: latest, rows: rows.slice(index, index + 64) });
          }
          if (signal.aborted) break;
          this.requireSession(owner, request.sessionId);
          yield { type: 'ready', cursor: latest };
          cursor = latest;
          pending = true;
          continue;
        }
        const next = batch.at(-1)?.cursor ?? cursor;
        yield codec.parse({ type: 'events', baseCursor: cursor, cursor: next,
          events: batch.map(event => ({ cursor: event.cursor, rowId: event.row_id, row: event.value ? sessionRow(JSON.parse(event.value)) : null })),
          session, tasks });
        cursor = next;
        if (cursor < latest) pending = true;
      }
    } finally { this.observers.delete(observer); signal.removeEventListener('abort', wake); }
  }
  async *watchRecords(owner: string, after: number, signal: AbortSignal): AsyncIterable<RuntimeRecordsPage> {
    if (this.observers.size >= 512) throw new RemoteError('client/domain', 'Subscription quota exceeded', { code: 'subscription_limit' });
    let pending = true, initial = true, resume: (() => void) | undefined;
    const wake = () => { pending = true; resume?.(); resume = undefined; };
    const observer = { owner, request: { kind: 'records' as const, after }, wake };
    this.observers.add(observer);
    signal.addEventListener('abort', wake, { once: true });
    try {
      while (!signal.aborted) {
        if (!pending) await new Promise<void>(resolve => { resume = resolve; });
        if (signal.aborted) break;
        pending = false;
        const page = await this.recordsPage(owner, after);
        if (signal.aborted) break;
        if (initial || page.records.length) yield page;
        initial = false;
        after = page.cursor;
        if (page.more) pending = true;
      }
    } finally { this.observers.delete(observer); signal.removeEventListener('abort', wake); }
  }
  async setPreferences(owner: string, request: PreferencesCommand, auth?: RuntimeAuthorization): Promise<PreferencesProjection> {
    const fence = auth ? this.writeFence(owner, auth) : undefined;
    const admit = () => {
      fence?.assertActive();
      this.assertRecordsGeneration(request.epoch);
    };
    admit();
    return this.atomicCommand(owner, request.operationId, { kind: 'preferences.set', ...request }, () => applyPreferences(this.store, owner, request), admit, fence);
  }

  private assertRecordsGeneration(epoch: string | undefined) {
    if (!epoch || epoch !== recordsEpoch(this.store)) throw new RemoteError('client/domain', 'records_generation_changed', { code: 'records_generation_changed' });
  }
  async savePluginLayout(owner: string, request: SavePluginLayout, auth: RuntimeAuthorization): Promise<SystemDocument> {
    const fence = this.writeFence(owner, auth);
    this.assertRecordsGeneration(request.epoch);
    return this.atomicCommand(owner, request.operationId, { kind: 'plugins.layout.save', ...request },
      () => {
        try { return this.plugins.files.save(owner, PLUGIN_LAYOUT_PATH, request.content, request.expected, request.revision); }
        catch (error) {
          if (error instanceof Error && error.message === 'system_revision_conflict') throw new RemoteError('client/conflict', 'Plugin layout revision changed', {});
          throw error;
        }
      }, fence.assertActive, fence);
  }
  async resourceCommand(owner: string, request: ResourceCommand): Promise<RuntimeJson> {
    if (!this.resources) throw new Error('resource_domain_unavailable');
    this.assertRecordsGeneration(request.epoch);
    try { return executeResourceCommand(this.resources, owner, request); }
    catch (error) {
      if (error instanceof RemoteError) throw error;
      throwResourceFailure(resourceFailure(error).code);
    }
  }
  /** Only synchronous SQL + durable file intents may use this transaction. */
  private async atomicCommand<T>(owner: string, operationId: string, payload: unknown, run: () => T, admit?: () => void, fence?: FileIntentFence): Promise<T> {
    if (!/^[a-zA-Z0-9_-]{16,100}$/.test(operationId)) throw new RemoteError('gateway/bad-request', 'Invalid operation id', {});
    const digest = crypto.createHash('sha256').update(canonical(payload)).digest('hex');
    try {
      const result = this.store.systemFiles.withOperation(owner, operationId, () => this.store.db.transaction(() => {
        admit?.();
        const old = this.store.db.prepare('SELECT digest,status,result FROM client_commands WHERE owner_id=? AND operation_id=?').get(owner, operationId) as { digest: string; status: string; result: string } | undefined;
        if (old) {
          if (old.digest !== digest) throw new RemoteError('client/conflict', 'Operation id reused with different content', {});
          if (old.status !== 'completed') throw new RemoteError('client/uncertain', 'Command requires reconciliation', {});
          return { value: JSON.parse(old.result) as T, fresh: false };
        }
        const value = run();
        admit?.();
        this.store.db.prepare("INSERT INTO client_commands(owner_id,operation_id,digest,status,result) VALUES(?,?,?,'completed',?)").run(owner, operationId, digest, JSON.stringify(value));
        return { value, fresh: true };
      }).immediate(), fence);
      if (result.fresh) {
        try { this.store.systemFiles.flush({ owner, id: operationId }, fence); }
        catch (error) {
          if (error instanceof RemoteError) throw error;
          throw new RemoteError('client/uncertain', 'Command file intent requires reconciliation', {});
        }
      }
      const receipt = this.commandReceipt(owner, operationId);
      if (receipt.status !== 'completed') throw new RemoteError('client/uncertain', 'Command file intent requires reconciliation', {});
      admit?.();
      return result.value;
    } catch (error) { throw this.failure(error); }
  }
  async commitRecords(owner: string, request: RuntimeRecordsCommit): Promise<RuntimeRecordsReceipt> {
    if (!/^[a-zA-Z0-9_-]{16,100}$/.test(request.operationId) || !request.mutations.length || request.mutations.length > 20000) throw new RemoteError('gateway/bad-request', 'Invalid record transaction', {});
    const digest = crypto.createHash('sha256').update(canonical({ kind: 'records', ...request })).digest('hex');
    try {
      // SQL, operation deduplication and file intents commit together; a stored
      // SQL result is not yet proof that the conditional filesystem effect won.
      const result = this.store.systemFiles.withOperation(owner, request.operationId, () => this.store.db.transaction(() => {
        const old = this.store.db.prepare('SELECT digest,status,result FROM client_commands WHERE owner_id=? AND operation_id=?').get(owner, request.operationId) as { digest: string; status: string; result: string } | undefined;
        if (old) {
          if (old.digest !== digest) throw new RemoteError('client/conflict', 'Operation id reused with different content', {});
          if (old.status !== 'completed') throw new RemoteError('client/uncertain', 'Transaction requires reconciliation', {});
          return JSON.parse(old.result) as RuntimeRecordsReceipt;
        }
        // Endpoint retained for old receipt consumers (including native during
        // its migration). It can no longer admit a new arbitrary table write.
        throw new Error('domain_command_required');
      })());
      const receipt = await this.receipt(owner, request.operationId);
      if (receipt.status === 'completed') return result;
      if (receipt.status === 'failed') throw new RemoteError('client/domain', 'File intent was explicitly discarded', { code: receipt.code });
      throw new RemoteError('client/uncertain', 'Record file intent requires reconciliation', {});
    } catch (error) { throw this.failure(error); }
  }
  async editLearning(owner: string, request: ClientLearningCommand, auth?: RuntimeAuthorization): Promise<RuntimeRecordsReceipt> {
    if (!request.edits.length || request.edits.length > 20000) throw new RemoteError('gateway/bad-request', 'Invalid learning edits', {});
    const fence = auth ? this.writeFence(owner, auth) : undefined;
    const assertGeneration = () => {
      fence?.assertActive();
      this.assertRecordsGeneration(request.epoch);
    };
    assertGeneration(); // Do not even synchronize skill files on a stale request.
    if (request.edits.some(edit => edit.kind === 'skillDefinition' || edit.kind === 'skillReference')) this.store.skillRecords.sync(owner);
    return this.atomicCommand(owner, request.operationId, { kind: 'learning', edits: request.edits }, () => {
      const records = new CloudRecords(this.store);
      // The whole reference membership is a CAS precondition, not only the rows
      // the browser happened to see. An inserted/moved reference after the read
      // must roll back the package instead of surviving an intended replacement
      // or becoming orphaned by a concurrent definition deletion.
      for (const edit of request.edits) {
        if (edit.kind === 'clearStudySnapshot') {
          try { new RecordProjections(this.store).assertStudySnapshot(owner, edit.snapshot); }
          catch { throw new CloudConflict('studyDays', '*', ['snapshot']); }
        }
        if (edit.kind !== 'skillDefinition' || !edit.referencesSnapshot) continue;
        const skillId = (edit.value ?? edit.expected)?.id;
        const observed = edit.referencesSnapshot;
        const version = (this.store.db.prepare("SELECT version FROM client_collection_heads WHERE owner_id=? AND table_name='skillRefs' AND parent=?")
          .get(owner, `parent:${JSON.stringify(skillId)}`) as { version: number } | undefined)?.version ?? 0;
        if (!skillId || !Number.isSafeInteger(observed.version) || observed.version !== version || observed.epoch !== recordsEpoch(this.store)) {
          throw new CloudConflict('skillRefs', skillId ?? 0, ['membership']);
        }
      }
      // Preserve the original transaction through skill package staging. Applying
      // each row separately can resync pending files against disk between the
      // definition and its references, tombstoning the not-yet-installed package.
      return { ...records.apply(owner, clientLearningMutations(records, owner, request.edits)), epoch: recordsEpoch(this.store) };
    }, assertGeneration, fence);
  }
  private failure(error: unknown, admissionRejected = false) {
    if (error instanceof RemoteError) return error;
    if (error instanceof CloudConflict) return new RemoteError('client/record-conflict', 'Record changes require reconciliation', { table: error.table, key: error.key, fields: error.fields });
    const code = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'domain_failed';
    if (code === 'domain_failed') console.error('client_domain_failed', error);
    return new RemoteError('client/domain', 'Domain request failed', { code, ...(admissionRejected ? { admissionRejected: true } : {}) });
  }
  diagnostics() { return { subscriptions: this.observers.size + this.journals.size, revision: this.cursor, commands: this.inflight.size }; }
  close() { clearInterval(this.timer); clearTimeout(this.fileWake); this.fileWatcher?.close(); for (const observer of [...this.observers, ...this.journals]) observer.wake(); }
}
