import { db } from '../store/db';
import { normalizeUserName, useSettings, type Settings } from '../store/settings';
import { cloud } from './state';
import { create } from 'zustand';
import { normalizeUiLanguage } from '../i18n/locale';
import { normalizeAgentInstructions } from '../harness/agentInstructions';
import type { DurableCommand, DurableCommands } from '@wangke/client-core';
import type { PreferencesCommand, PreferencesProjection, RuntimeJson } from '@wangke/contracts/client-runtime';
import { serverRuntime, isCurrentServerRuntime } from '../client/bootstrap';
import { accountLifecycle, accountLifetime, type AccountLifetime } from '../client/account-lifecycle';
import { dataGeneration, generationChanged, hasDataGeneration } from '../client/data-generation';
import { captureExitDispatch, captureExitSave } from '../client/exit-review';

// Account preferences only. Credentials, device relays and legacy sync endpoints
// are deliberately absent from the data protocol.
const keys = ['contextWindow', 'asrConcurrency', 'thinkingEnabled', 'thinkingEffort', 'captionScale',
  'agentRounds', 'agentInstructions', 'danmakuEnabled', 'customRates', 'shortcuts', 'theme', 'uiLanguage', 'accentColor', 'fontScale',
  'dynamicColor', 'studyTrackingEnabled', 'studyIdleMinutes', 'htmlRemoteAssets', 'favorites', 'savedModels', 'userName'] as const;
export const libraryPreferenceKeys: readonly string[] = keys;
let applying = false;
let unsubscribe: (() => void) | undefined;
let stopProjection: (() => void) | undefined;
let commands: { lifetime: AccountLifetime; drain: DurableCommands<PreferencesCommand> } | undefined;
// Local subscription incarnation only; account invalidation belongs to lifetime.
let generation = 0;
let detachLifetime: (() => void) | undefined;
const prefix = 'preferences-command:';
const inspections = new WeakMap<object, () => boolean>();
const confirmedByAccount = new WeakMap<AccountLifetime, Map<string, RuntimeJson>>();
function preferenceProjection(value: RuntimeJson): PreferencesProjection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('protocol_preferences_projection');
  const { values } = value;
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('protocol_preferences_projection');
  return { values };
}
type PreferenceIntent = DurableCommand<PreferencesCommand>;
export const usePreferenceSaveStatus = create<{ pending: PreferenceIntent[]; error: string }>()(() => ({ pending: [], error: '' }));
// The journal port lives only as long as this account session. Old disk rows
// are read by explicit recovery, never by this adapter.
const activeCommands = new WeakMap<AccountLifetime, Map<string, PreferenceIntent>>();
function commandsFor(lifetime: AccountLifetime) {
  lifetime.assertCurrent();
  let active = activeCommands.get(lifetime);
  if (!active) {
    const journal = new Map<string, PreferenceIntent>();
    active = journal;
    activeCommands.set(lifetime, active);
    lifetime.own(() => { journal.clear(); activeCommands.delete(lifetime); });
  }
  return active;
}

accountLifecycle.onDisposed(() => usePreferenceSaveStatus.setState({ pending: [], error: '' }));

function publish(lifetime: AccountLifetime) {
  usePreferenceSaveStatus.setState({ pending: [...commandsFor(lifetime).values()], error: '' });
}

export function readCurrentPreferenceOriginals(lifetime: AccountLifetime) {
  return [...(activeCommands.get(lifetime)?.values() ?? [])];
}

function confirmedPreferences(lifetime: AccountLifetime) {
  lifetime.assertCurrent();
  let values = confirmedByAccount.get(lifetime);
  if (!values) {
    values = new Map();
    confirmedByAccount.set(lifetime, values);
    lifetime.own(() => { confirmedByAccount.delete(lifetime); });
  }
  return values;
}

async function preferenceCommands() {
  const owner = cloud.userId, database = db;
  const lifetime = accountLifetime(owner);
  if (commands?.lifetime === lifetime) return commands.drain;
  commands?.drain.dispose();
  const runtime = await serverRuntime(owner);
  lifetime.assertCurrent();
  if (database !== db || owner !== cloud.userId || !isCurrentServerRuntime(runtime)) throw new Error('client_account_changed');
  if (commands?.lifetime === lifetime) return commands.drain;
  const { DurableCommands } = await import('@wangke/client-core');
  lifetime.assertCurrent();
  if (commands?.lifetime === lifetime) return commands.drain;
  const active = commandsFor(lifetime);
  const drain = new DurableCommands<PreferencesCommand>({
    list: async () => [...active.values()],
    save: async command => {
      lifetime.assertCurrent();
      if (!active.has(command.operationId)) throw new Error('preference_command_changed');
      active.set(command.operationId, command);
      publish(lifetime);
      if (command.error === generationChanged) loadPreferences();
    },
    remove: async operationId => { lifetime.assertCurrent(); active.delete(operationId); publish(lifetime); },
    acknowledge: async (operationId, value) => {
      // Install this command's confirmed values before removing its overlay.
      // Otherwise another quick edit can still read the pre-ack cache as its CAS
      // baseline while the preferences subscription is catching up.
      lifetime.assertCurrent();
      const changes = active.get(operationId)?.request.changes ?? [];
      const values = confirmedPreferences(lifetime), projection = preferenceProjection(value as RuntimeJson);
      active.delete(operationId);
      for (const change of changes) {
        // A newer watch value must not be rolled back by an older receipt.
        if (JSON.stringify(values.get(change.key) ?? null) === JSON.stringify(change.expected))
          values.set(change.key, projection.values[change.key] ?? null);
      }
      loadPreferences();
      publish(lifetime);
    },
  }, { receipt: runtime.receipt, send: runtime.setPreferences, replaySafe: true,
    current: () => lifetime.current() && database === db && cloud.enabled && cloud.userId === owner && isCurrentServerRuntime(runtime) });
  commands = { lifetime, drain };
  lifetime.own(() => { drain.dispose(); if (commands?.drain === drain) commands = undefined; });
  return drain;
}
let commandSequence = 0;
function stagePreferences(rows: { id: typeof keys[number]; value: RuntimeJson }[], database = db, lifetime = accountLifetime(cloud.userId)) {
  lifetime.assertCurrent();
  const epoch = dataGeneration(lifetime), active = commandsFor(lifetime);
  if (database !== db) throw new Error('client_account_changed');
  const operationId = `preferences-${Date.now()}-${String(commandSequence++).padStart(8, '0')}-${crypto.randomUUID()}`;
  // Keep the original CAS, including edits depending on an earlier in-flight
  // value. A later account watch never rewrites these expected values.
  const expected = new Map(confirmedPreferences(lifetime));
  for (const command of active.values()) for (const change of command.request.changes) expected.set(change.key, change.value);
  const changes = rows.map(row => ({ key: row.id, value: row.value, expected: expected.get(row.id) ?? null }));
  active.set(operationId, { operationId, request: { operationId, epoch, changes }, state: 'queued' });
  publish(lifetime);
  return operationId;
}
function applyProjection(value: PreferencesProjection, database = db) {
  const current = generation, owner = cloud.userId;
  const lifetime = accountLifetime(owner);
  if (database !== db) return;
  const confirmed = confirmedPreferences(lifetime);
  confirmed.clear();
  for (const key of keys) if (Object.hasOwn(value.values, key)) confirmed.set(key, value.values[key]);
  if (lifetime.current() && database === db && current === generation && owner === cloud.userId) loadPreferences();
}

/** A direct system-file save is already committed; do not enqueue it as a second write. */
export async function applySystemAgentInstructions(text: string, database = db) {
  const lifetime = accountLifetime(cloud.userId);
  if (database !== db) throw new Error('client_account_changed');
  confirmedPreferences(lifetime).set('agentInstructions', text);
  applying = true;
  try { useSettings.setState({ agentInstructions: text }); } finally { applying = false; }
}

function loadPreferences() {
  const database = db, owner = cloud.userId, current = generation;
  const lifetime = accountLifetime(owner);
  const pending = readCurrentPreferenceOriginals(lifetime);
  if (!lifetime.current() || database !== db || owner !== cloud.userId || current !== generation) return;
  const values: Record<string, RuntimeJson | undefined> = {};
  const baseline = useSettings.getInitialState();
  for (const key of keys) values[key] = baseline[key] as RuntimeJson;
  for (const [key, value] of confirmedPreferences(lifetime)) values[key] = value;
  // Pending preference intent is an explicit UI overlay, not committed storage.
  for (const command of pending) if (command.error !== generationChanged) for (const change of command.request.changes) values[change.key] = change.value;
  if (!lifetime.current() || database !== db || owner !== cloud.userId || current !== generation) return;
  // 云偏好直接 setState，不经过 Settings.update 的输入校验。
  if (Object.hasOwn(values, 'uiLanguage')) values.uiLanguage = normalizeUiLanguage(values.uiLanguage);
  if (Object.hasOwn(values, 'userName')) values.userName = normalizeUserName(values.userName);
  if (Object.hasOwn(values, 'agentInstructions')) values.agentInstructions = normalizeAgentInstructions(values.agentInstructions);
  const state = useSettings.getState();
  for (const key of Object.keys(values)) if (JSON.stringify(values[key]) === JSON.stringify(state[key as keyof Settings])) delete values[key];
  if (!Object.keys(values).length) return;
  applying = true;
  try { useSettings.setState(values); } finally { applying = false; }
}

export async function startPreferences(initialLanguage?: Settings['uiLanguage']) {
  stopPreferences();
  const current = generation, owner = cloud.userId, database = db;
  const lifetime = accountLifetime(owner);
  const canSaveInitialLanguage = captureExitDispatch(lifetime);
  detachLifetime = lifetime.own(stopPreferences);
  const runtime = await serverRuntime(owner);
  if (current !== generation || owner !== cloud.userId || database !== db || !isCurrentServerRuntime(runtime)) return;
  const initial = await runtime.read({ kind: 'preferences' });
  if (current !== generation || owner !== cloud.userId || database !== db || !isCurrentServerRuntime(runtime)) return;
  applyProjection(preferenceProjection(initial.value), database);
  if (current !== generation || owner !== cloud.userId || database !== db || !isCurrentServerRuntime(runtime)) return;
  // 首次登录/旧账号尚无该字段时，把登录前的选择作为账号偏好；不是设备解析出的 locale。
  if (initialLanguage && initialLanguage !== 'auto' && canSaveInitialLanguage() && hasDataGeneration(lifetime) && !confirmedPreferences(lifetime).has('uiLanguage')) {
    const operationId = stagePreferences([{ id: 'uiLanguage', value: initialLanguage }], database, lifetime);
    void drainPreferences({ operationId, canSend: canSaveInitialLanguage }).catch(error => {
      if (lifetime.current() && database === db) usePreferenceSaveStatus.setState({ error: String(error) });
    });
  }
  if (current !== generation || owner !== cloud.userId || database !== db || !isCurrentServerRuntime(runtime)) return;
  const model = runtime.preferences();
  const apply = () => {
    const snapshot = model.getSnapshot();
    if (snapshot.status !== 'ready' || !snapshot.data || current !== generation || database !== db || cloud.userId !== owner || !isCurrentServerRuntime(runtime)) return;
    try { applyProjection(preferenceProjection(snapshot.data), database); }
    catch (error) { usePreferenceSaveStatus.setState({ error: String(error) }); }
  };
  const off = model.subscribe(apply), release = model.acquire();
  stopProjection = () => { off(); release(); };
  apply();
  unsubscribe = useSettings.subscribe((next, previous) => {
    if (applying || current !== generation || owner !== cloud.userId || database !== db) return;
    const changes = keys.filter(key => JSON.stringify(next[key]) !== JSON.stringify(previous[key]));
    if (!changes.length) return;
    const rows = changes.map(id => ({ id, value: JSON.parse(JSON.stringify(next[id as keyof Settings] ?? null)) as RuntimeJson }));
    try {
      const canSend = captureExitDispatch(lifetime);
      const operationId = stagePreferences(rows, database, lifetime);
      if (!canSend()) return;
      void drainPreferences({ operationId, canSend }).catch(error => {
        if (current === generation && database === db && cloud.userId === owner && isCurrentServerRuntime(runtime)) usePreferenceSaveStatus.setState({ error: String(error) });
      });
    } catch (error) {
      if (!lifetime.current() || current !== generation || database !== db || cloud.userId !== owner) return;
      loadPreferences();
      usePreferenceSaveStatus.setState({ error: String(error) });
    }
  });
}

export async function flushPreferences(reconcileOnly = false) {
  const lifetime = accountLifetime(cloud.userId);
  const canSend = captureExitDispatch(lifetime);
  if (cloud.enabled && commandsFor(lifetime).size) await drainPreferences({ canSend, reconcileOnly: reconcileOnly || !canSend() });
}

export async function savePreferencesDuringExit(lifetime: AccountLifetime, operationId: string) {
  lifetime.assertCurrent();
  const canSend = captureExitSave(lifetime);
  if (!readCurrentPreferenceOriginals(lifetime).some(row => row.operationId === operationId && row.state !== 'conflict')) throw new Error('preferences_not_confirmed');
  await drainPreferences({ operationId, canSend });
}

async function drainPreferences(options: NonNullable<Parameters<DurableCommands<PreferencesCommand>['drain']>[0]>) {
  await (await preferenceCommands()).drain(options);
}

export function stopPreferences() {
  generation++;
  detachLifetime?.(); detachLifetime = undefined;
  unsubscribe?.(); unsubscribe = undefined;
  stopProjection?.(); stopProjection = undefined;
  commands?.drain.dispose(); commands = undefined;
}

export function isActivePreferenceCommand(operationId: string) {
  const lifetime = accountLifecycle.current();
  return !!lifetime?.current() && activeCommands.get(lifetime)?.has(operationId) === true;
}

export async function inspectPreferenceCommand(operationId: string) {
  const database = db, owner = cloud.userId, current = generation, lifetime = accountLifetime(owner);
  const runtime = await serverRuntime(owner);
  const valid = () => lifetime.current() && current === generation && database === db && owner === cloud.userId && isCurrentServerRuntime(runtime);
  if (!valid()) throw new Error('client_account_changed');
  const live = commandsFor(lifetime).get(operationId);
  const command = live ?? (await database.table<{ value: PreferenceIntent }>('_cloudMeta').get(prefix + operationId))?.value;
  if (!valid()) throw new Error('client_account_changed');
  if (!command) throw new Error('preference_command_not_found');
  const [receipt, projection] = await Promise.all([runtime.receipt(operationId), runtime.read({ kind: 'preferences' })]);
  if (!valid()) throw new Error('client_account_changed');
  const detail = { command, receipt, server: preferenceProjection(projection.value) };
  if (live) inspections.set(detail, valid);
  return detail;
}

/** A discarded current intent is never converted into a successor. Re-editing
 * in Settings is a separate action against the then-current server value. */
export function discardPreferenceIntent(inspected: Awaited<ReturnType<typeof inspectPreferenceCommand>>) {
  if (!inspections.get(inspected)?.()) throw new Error('client_account_changed');
  const lifetime = accountLifetime(cloud.userId), active = commandsFor(lifetime);
  const { operationId, state } = inspected.command;
  if (state !== 'conflict' || active.get(operationId) !== inspected.command) throw new Error('preference_command_changed');
  active.delete(operationId);
  loadPreferences();
  publish(lifetime);
}

export async function migratePreferences(snapshot = localStorage.getItem('wangke-settings'), legacyRows: { id: string; value: RuntimeJson }[] = []) {
  const lifetime = accountLifetime(cloud.userId), database = db;
  const canSend = captureExitDispatch(lifetime);
  const saved = { ...JSON.parse(snapshot ?? 'null')?.state, ...Object.fromEntries(legacyRows.map(row => [row.id, row.value])) };
  if (!saved || typeof saved !== 'object') return;
  const runtime = await serverRuntime(lifetime.account);
  lifetime.assertCurrent();
  const { value } = await runtime.read({ kind: 'preferences' });
  lifetime.assertCurrent();
  if (!value || typeof value !== 'object' || Array.isArray(value) || !value.values || typeof value.values !== 'object' || Array.isArray(value.values)) throw new Error('protocol_preferences_projection');
  const serverValues = value.values;
  const rows = keys.filter(id => !Object.hasOwn(serverValues, id) && saved[id] !== undefined)
    .map(id => ({ id, value: id === 'uiLanguage' ? normalizeUiLanguage(saved[id]) : saved[id] }));
  if (rows.length) {
    if (!canSend()) throw new Error('client_exit_review_open');
    const operationId = stagePreferences(rows, database, lifetime);
    await drainPreferences({ operationId, canSend });
    if (commandsFor(lifetime).has(operationId)) throw new Error('preferences_not_confirmed');
  }
}
