import { create } from 'zustand';
import { db, useCloudDatabase } from '../store/db';
import { clearLegacyProjectionCaches } from './cache';
import { cloud, cloudRequest } from './state';
import type { CloudConfig } from '@wangke/contracts/cloud';
import { useSettings } from '../store/settings';
import { flushPreferences, startPreferences, stopPreferences } from './preferences';
import { apiUrl } from '../api/base';
import { isLostCloudTransaction } from './transactions';
import { reasoningProviderOf } from '@wangke/study-core/model/reasoning';
import { serverRuntime, isCurrentServerRuntime, disposeServerRuntime } from '../client/bootstrap';
import type { ProjectionTable } from '@wangke/contracts/client-runtime';
import { currentRecordHead, decodeRecordHead, publishRecordHead, readRecordHead } from '../client/record-head';
import { drainLearning, observeLearningCommands, readActiveLearningCommands } from '../client/learning';
import { hasDataGeneration, pinDataGeneration } from '../client/data-generation';
import { accountLifetime, type AccountLifetime } from '../client/account-lifecycle';
import { startResourceCommands } from '../client/resource-commands';
import { applyTaskModelDefaults, useTaskModel, useTaskModelDefaults } from '../store/taskModel';

/**
 * Sync is background maintenance and stays silent. `error` is reserved for
 * problems the user must act on (record conflict, broken local database).
 * Network/server hiccups only set `degradedSince` + `detail` while the loops
 * retry by themselves; the UI surfaces them only once they persist.
 * `healthySince` is when the connection last became usable (0 while degraded),
 * so "taking too long" thresholds measure time the client could actually confirm.
 */
export const useCloudSync = create<{ pending: number; error: string; syncedAt: number; recordsRevision: number;
  conversationsRevision: number; degradedSince: number; detail: string; healthySince: number;
  queued: number; uncertain: number; conflicts: number; oldestPendingAt: number; cursor: number; highWater: number; rebuildReason: string;
}>()(() => ({ pending: 0, error: '', syncedAt: 0, recordsRevision: 0, conversationsRevision: 0, degradedSince: 0, detail: '', healthySince: Date.now(),
  queued: 0, uncertain: 0, conflicts: 0, oldestPendingAt: 0, cursor: 0, highWater: 0, rebuildReason: '' }));
function actionableMessage(error: unknown) {
  const detail = (error as { detail?: { table?: string; key?: unknown } }).detail;
  if ((error as Error)?.message === 'sync_conflict') return `同步冲突：${detail?.table}/${String(detail?.key)}。本机修改已保留，请在云端管理中处理。`;
  if (isLostCloudTransaction(error)) return '浏览器本地数据库连接异常，同步正在自动恢复，无需任何操作，请不要清除网站数据。';
  return '';
}
// Which loop raised the current `error`, so the other loop's success does not hide it.
let errorSource: 'flush' | 'follow' | '' = '';
function reportSyncFailure(error: unknown, source: 'flush' | 'follow') {
  if ((error as Error)?.message === 'client_account_changed') return;
  const actionable = actionableMessage(error), detail = error instanceof Error ? error.message : String(error);
  if (actionable) { errorSource = source; useCloudSync.setState({ error: actionable, detail }); }
  else useCloudSync.setState(state => ({ degradedSince: state.degradedSince || Date.now(), healthySince: 0, detail }));
}
function reportSyncHealthy(source: 'flush' | 'follow') {
  const clearError = source === 'flush' || errorSource === source;
  if (clearError) errorSource = '';
  useCloudSync.setState(state => ({ degradedSince: 0, detail: '', healthySince: navigator.onLine ? state.healthySince || Date.now() : 0, ...(clearError && state.error ? { error: '' } : {}) }));
}
let stopChanges: (() => void) | undefined;
let retryRecords: (() => void) | undefined;
let flight: Promise<boolean> | undefined;
let repeatFlight = false;
let syncPhase: { name: string; since: number } = { name: 'idle', since: Date.now() };
const phase = (name: string) => { syncPhase = { name, since: Date.now() }; };
export const cloudSyncDiagnostics = () => {
  const { pending, queued, uncertain, conflicts, oldestPendingAt, cursor, highWater, rebuildReason } = useCloudSync.getState();
  return { phase: syncPhase.name, phaseAgeMs: Date.now() - syncPhase.since, flight: !!flight,
    pending, queued, uncertain, conflicts, oldestPendingAgeMs: oldestPendingAt ? Date.now() - oldestPendingAt : 0,
    cursor, highWater, revisionDistance: Math.max(0, highWater - cursor), rebuildReason };
};
function publishCommandDiagnostics(lifetime: AccountLifetime) {
  const commands = readActiveLearningCommands(lifetime);
  const queued = commands.filter(row => row.state === 'queued').length;
  const uncertain = commands.filter(row => row.state === 'uncertain').length;
  const conflicts = commands.filter(row => row.state === 'conflict').length;
  useCloudSync.setState({ pending: commands.length, queued, uncertain, conflicts, oldestPendingAt: commands[0]?.createdAt ?? 0 });
}
let configSignature = '';
let configCheckedAt = 0;

export function applyCloudConfig(config: CloudConfig) {
  configSignature = JSON.stringify(config);
  configCheckedAt = Date.now();
  useSettings.setState({
    providers: config.providers.map(p => ({ id: p.id, name: p.name, catalogId: p.catalogId, protocol: p.protocol, serves: p.serves,
      deploymentProtocols: Object.fromEntries((p.deployments ?? []).map(d => [d.model, d.protocol])),
      reasoningProvider: reasoningProviderOf(p),
      deploymentReasoningProviders: Object.fromEntries((p.deployments ?? []).map(d => [d.model, reasoningProviderOf({ baseUrl: d.baseUrl ?? p.baseUrl, catalogId: p.catalogId })])),
      stateScope: config.modelRevision ? `configuration:${config.modelRevision}` : undefined,
      baseUrl: apiUrl(`/api/v1/cloud/model-gateway/providers/${encodeURIComponent(p.id)}`), apiKey: p.configured ? 'server-managed' : 'server-local', gatewayManaged: true })),
    llmModel: config.llmModel, visionModel: config.visionModel, asrModel: config.asrModel,
    ...decisionPatch(config),
    syncEnabled: false,
  });
  applyTaskModelDefaults(cloud.userId, config);
}

/**
 * 决策模型只认服务器配置：旧本机安装留下的决策凭据不能绕过服务器。
 * 选了决策模型也不会自动打开技能路由 / 上下文压缩，仍需用户在设置里单独开启。
 */
function decisionPatch(config: CloudConfig) {
  const ref = config.decisionModel;
  const state = useSettings.getState();
  if (!ref?.model || !config.providers.some(p => p.id === ref.providerId)) {
    return { jev: { skillRouting: false, contextCompression: false }, decisionModel: { providerId: '', model: '' } };
  }
  const saved = state.savedModels ?? [];
  const known = saved.some(m => m.providerId === ref.providerId && m.model === ref.model && m.slots.includes('decision'));
  return {
    decisionModel: { providerId: ref.providerId, model: ref.model },
    ...(known ? {} : { savedModels: [...saved, { ...ref, name: '', slots: ['decision' as const], modelType: 'decision', toolCalling: false, decisionProtocol: 'typesafe-systemone' as const }] }),
  };
}

/** Compatibility for explicit callers; the authoritative value is the return
 * value, never a side effect on a retired table. */
export async function readRecordKeys<T>(table: ProjectionTable, keys: (string | number)[]): Promise<(T | undefined)[]> {
  if (!keys.length) return [];
  if (!cloud.enabled) throw new Error('client_unauthenticated');
  const lifetime = accountLifetime(cloud.userId);
  const { readPrivateRecordKeys } = await import('../client/private-records');
  lifetime.assertCurrent();
  return readPrivateRecordKeys<T>(table, keys);
}

async function syncCycle(lifetime: AccountLifetime) {
  lifetime.assertCurrent();
  phase('cycle:begin');
  const database = db;
  const owner = cloud.userId;
  const runtime = await serverRuntime(owner);
  const guard = () => { lifetime.assertCurrent(); if (database !== db || owner !== cloud.userId || !isCurrentServerRuntime(runtime)) throw new Error('client_account_changed'); };
  guard();
  if (Date.now() - configCheckedAt > 15000) {
    const config = await cloudRequest<CloudConfig>('/config', { signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]) });
    guard();
    configCheckedAt = Date.now();
    if (JSON.stringify(config) !== configSignature) applyCloudConfig(config);
  }
  await readRecordHead(runtime, guard);
  await drainLearning();
  guard();
  useCloudSync.setState({ syncedAt: Date.now() });
  reportSyncHealthy('flush');
}

export function flushCloud(background = false): Promise<void> {
  if (!cloud.enabled) return Promise.resolve();
  const lifetime = accountLifetime(cloud.userId);
  if (flight) {
    repeatFlight = true;
    return flight.then(async completed => {
    lifetime.assertCurrent();
    // An explicit caller joining skipped maintenance still needs a durable
    // drain and head validation, even when there are no local edits to push.
    if (!background && !completed) await flushCloud();
    });
  }
  if (!flight) {
    repeatFlight = false;
    const database = db;
    const owner = cloud.userId;
    const attempt = (async () => {
    const drain = async () => {
      do {
      lifetime.assertCurrent();
      repeatFlight = false;
      phase('drain:preferences');
      // Maintenance and reconnect can confirm earlier writes, never submit drafts.
      await flushPreferences(true).catch(() => {});
      lifetime.assertCurrent();
      await syncCycle(lifetime);
      if (database !== db || owner !== cloud.userId) throw new Error('client_account_changed');
      lifetime.assertCurrent();
      } while (repeatFlight);
    };
    phase('lock:waiting');
    if (navigator.locks) return navigator.locks.request(`cloud-sync:${cloud.userId}`, { ifAvailable: background }, async lock => {
      // Periodic cache maintenance must not build a queue ahead of a new tab's
       // initial head validation or an explicit durable-write flush.
      if (!lock) return false;
      await drain();
      return true;
    });
    await drain();
    return true;
  })().catch(error => {
    if (lifetime.current() && database === db && owner === cloud.userId) reportSyncFailure(error, 'flush');
    throw error;
  }).finally(() => { if (flight === attempt) { flight = undefined; phase('idle'); } });
    flight = attempt;
  }
  return flight.then(() => { lifetime.assertCurrent(); if (!background) retryRecords?.(); });
}

export async function resolveCloudConflict() {
  const lifetime = accountLifetime(cloud.userId);
  const rows = readActiveLearningCommands(lifetime);
  if (!rows.length) return;
  const { encodeRecoveryValue, downloadRecoveryJson } = await import('./recovery-export');
  const encoded = await encodeRecoveryValue(rows);
  downloadRecoveryJson(JSON.stringify(encoded), 'wangke-learning-originals', lifetime);
}

export interface StartCloudOptions {
  /**
   * Return after account setup, without opening IndexedDB. Configuration,
   * preferences and the scalar record head retry in the background.
   * Views independently request their authoritative scopes; no account body
   * baseline is downloaded in either mode. Default waits for these small
   * remote startup stages, useful for diagnostics and integration tests.
   */
  background?: boolean;
  /** Captured by the authentication response. If absent, this lifetime is read-only. */
  epoch?: string;
  /** Only an explicit choice in the unauthenticated gate, not an old account setting. */
  initialLanguage?: ReturnType<typeof useSettings.getState>['uiLanguage'];
}

export async function startCloud(owner: string, options: StartCloudOptions = {}) {
  disposeServerRuntime();
  flight = undefined;
  cloud.enabled = true; cloud.userId = owner;
  useCloudSync.setState({ ...useCloudSync.getInitialState(), healthySince: Date.now() });
  errorSource = '';
  useCloudDatabase(owner);
  const lifetime = accountLifetime(owner);
  lifetime.own(() => {
    stopPreferences();
    stopChanges?.(); stopChanges = undefined;
    retryRecords = undefined; flight = undefined;
    repeatFlight = false;
    configSignature = ''; configCheckedAt = 0;
    useTaskModelDefaults.setState({ defaults: null });
    useTaskModel.setState({ choices: {} });
  });
  const databaseAtStart = db;
  const guard = () => { lifetime.assertCurrent(); if (databaseAtStart !== db || owner !== cloud.userId) throw new Error('client_account_changed'); };
  // The record head still fences active reads, but never grants write authority.
  if (options.epoch) pinDataGeneration(lifetime, options.epoch);
  lifetime.own(observeLearningCommands(lifetime, () => publishCommandDiagnostics(lifetime)));
  // Do not inspect or promote legacy outbox rows just because an account signs
  // in. Their original bases and any unique bytes must remain available.
  // 登录前临时选择的语言在服务器偏好到达前保留。
  useSettings.setState({ ...useSettings.getInitialState(), uiLanguage: options.initialLanguage ?? 'auto' });
  // 本地阶段到此完成。远端阶段（config / 偏好 / 标量失效订阅）要么在后台跑，
  // 要么按调用方要求等它跑完。
  const remote = cloudRemotePhase(owner, lifetime, guard, options);
  if (options.background) {
    remote.catch(error => {
      if (lifetime.current()) reportSyncFailure(error, 'flush');
    });
    return;
  }
  await remote;
}

/** Recovery is installed before the first lightweight startup request. */
async function retryCloudStartup<T>(operation: () => Promise<T>, lifetime: AccountLifetime, guard: () => void): Promise<T> {
  let attempt = 0;
  for (;;) {
    guard();
    try { return await operation(); }
    catch (error) {
      guard();
      reportSyncFailure(error, 'flush');
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5)) * (0.8 + Math.random() * 0.4);
      await new Promise<void>(resolve => {
        const wake = () => { clearTimeout(timer); window.removeEventListener('online', wake); lifetime.signal.removeEventListener('abort', wake); resolve(); };
        const timer = setTimeout(wake, delay);
        window.addEventListener('online', wake, { once: true });
        lifetime.signal.addEventListener('abort', wake, { once: true });
        if (lifetime.signal.aborted) wake();
      });
    }
  }
}

async function cloudRemotePhase(
  owner: string,
  lifetime: AccountLifetime,
  guard: () => void,
  options: StartCloudOptions,
) {
  const recover = <T>(operation: () => Promise<T>) => options.background ? retryCloudStartup(operation, lifetime, guard) : operation();
  const config = await recover(() => cloudRequest<CloudConfig>('/config', { signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]) }));
  guard();
  applyCloudConfig(config);
  // Settings are independent of the bulk records projection.
  const preferences = recover(() => startPreferences(options.initialLanguage));
  const recordHead = recover(() => flushCloud());
  // Retry only the failed stage: a records outage must not tear down successful
  // preference subscriptions or abandon an in-flight local preference write.
  const results = await Promise.allSettled([preferences, recordHead]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  guard();
  if (hasDataGeneration(lifetime)) startResourceCommands();
  guard();
  let closed = false;
  let follow: { dispose(): void; restart(): void } | undefined;
  const online = () => { if (lifetime.current()) void flushCloud().then(() => { if (lifetime.current()) follow?.restart(); }).catch(() => {}); };
  // Maintain healthySince: 0 while offline/degraded, the recovery time otherwise.
  const health = () => {
    if (closed || !lifetime.current()) return;
    const { degradedSince, healthySince } = useCloudSync.getState(), healthy = navigator.onLine && !degradedSince;
    if (healthy && !healthySince) useCloudSync.setState({ healthySince: Date.now() });
    else if (!healthy && healthySince) useCloudSync.setState({ healthySince: 0 });
  };
  const offHealth = useCloudSync.subscribe((state, previous) => { if (state.degradedSince !== previous.degradedSince) health(); });
  window.addEventListener('online', online);
  window.addEventListener('online', health);
  window.addEventListener('offline', health);
  health();
  stopChanges = () => { closed = true; follow?.dispose(); retryRecords = undefined; window.removeEventListener('online', online);
    window.removeEventListener('online', health); window.removeEventListener('offline', health); offHealth(); };
  {
    const runtime = await recover(() => serverRuntime(owner));
    guard(); if (closed) return;
    const model = runtime.recordHead();
    let headWork = Promise.resolve(), last = '';
    const observe = () => {
      const snapshot = model.getSnapshot();
      if (closed || !lifetime.current()) return;
      if (snapshot.status === 'error') { reportSyncFailure(new Error(snapshot.error), 'follow'); return; }
      if (snapshot.status !== 'ready' || !snapshot.data) return;
      const signature = JSON.stringify(snapshot.data);
      if (signature === last) return;
      last = signature;
      // This is an invalidation identity, NOT a cursor. No record body or
      // inferred table range is published and no global feed is filtered.
      headWork = headWork.then(async () => {
        guard(); if (closed) return;
        const latest = model.getSnapshot();
        if (latest.status !== 'ready' || latest.data === undefined || JSON.stringify(latest.data) !== signature) return;
        const head = decodeRecordHead(latest.data), previous = currentRecordHead(runtime);
        // An incomparable stream generation might itself be late. Confirm the
        // transition over HTTP before invalidating reads on that observation.
        if (previous && previous.epoch !== head.epoch) {
          const verified = await readRecordHead(runtime, guard);
          const observed = model.getSnapshot();
          if (verified.epoch !== head.epoch || observed.status !== 'ready' || JSON.stringify(observed.data) !== signature) return;
        } else publishRecordHead(runtime, head);
        guard();
        useCloudSync.setState(state => ({ recordsRevision: state.recordsRevision + 1, conversationsRevision: state.conversationsRevision + 1, syncedAt: Date.now() }));
        reportSyncHealthy('follow');
      }).catch(error => { last = ''; if (!closed && lifetime.current()) reportSyncFailure(error, 'follow'); });
    };
    const unsubscribe = model.subscribe(observe), release = model.acquire();
    follow = { dispose: () => { unsubscribe(); release(); }, restart: () => model.refresh() };
    observe();
    retryRecords = follow.restart;
  }
}

export function stopCloud() {
  // Do not leave private DOM visible while an offline or slow reload waits.
  document.documentElement.style.display = 'none';
  cloud.enabled = false;
  cloud.userId = '';
  disposeServerRuntime();
  stopChanges?.(); stopChanges = undefined;
  db.close();
  // Re-enter through the auth gate on a fresh JS realm: no parked conversations or model
  // settings from a previous identity remain visible after logout/session expiry.
  window.location.reload();
}

/** Discard this browser's cloud cache after a server-side account reset. */
export async function clearCloudLocalData() {
  const database = db;
  disposeServerRuntime();
  stopChanges?.(); stopChanges = undefined;
  flight = undefined;
  configSignature = '';
  configCheckedAt = 0;
  cloud.enabled = false;
  cloud.userId = '';
  useSettings.setState(useSettings.getInitialState());
  // Only confirmed projections are disposable. Keep command journals, drafts,
  // upload bytes and recovery evidence even after a server-side account reset.
  if (database !== db) throw new Error('client_account_changed');
  await clearLegacyProjectionCaches(database, () => {
    if (database !== db || cloud.enabled) throw new Error('client_account_changed');
  });
}
