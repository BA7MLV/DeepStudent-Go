import { accountLifecycle } from '../client/account-lifecycle';
import { db } from '../store/db';
import { downloadRecoveryJson, encodeRecoveryValue } from './recovery-export';
import { cloud } from './state';
import { clearLegacyProjectionCaches } from './cache';
import { clearModelLists } from '../api/modelListCache';
import type { ChatAttachment } from '../chat/attachments';
import { libraryPreferenceKeys, readCurrentPreferenceOriginals } from './preferences';
import { serverClient } from '../api/serverClient';
import { API_BASE_URL } from '../api/base';
import type { PreferencesCommand } from '@wangke/contracts/client-runtime';
import { readActiveLearningCommands } from '../client/learning';

function scope() {
  const lifetime = accountLifecycle.current(), database = db;
  if (!lifetime || !cloud.enabled || cloud.userId !== lifetime.account) throw new Error('client_unauthenticated');
  const guard = () => {
    lifetime.assertCurrent();
    if (database !== db || !cloud.enabled || cloud.userId !== lifetime.account) throw new Error('client_account_changed');
  };
  return { database, guard, lifetime };
}

/** No prefix matching for cache names; another app may share this origin. */
const runtimeCacheNames = ['app-demand-assets', 'handout-preview-fonts', 'pdfjs-cmaps-fonts', 'pdfjs-worker',
  'app-shell-html', 'app-shell-html-public-v2', 'wasm-runtime', 'wasm-runtime-public-v2'];

export async function clearRebuildableBrowserCaches() {
  const { database, guard, lifetime } = scope();
  await clearLegacyProjectionCaches(database, guard);
  guard();
  clearModelLists(lifetime);
  try {
    for (const key of ['deepstudent-chat-notifications', 'wangke-model-meta', 'wangke-model-list']) localStorage.removeItem(key);
  } catch { /* 浏览器可能禁用存储。 */ }
  try { sessionStorage.removeItem('wangke-library-navigation'); } catch { /* 同上。 */ }
  if (globalThis.caches) await Promise.all(runtimeCacheNames.map(name => caches.delete(name)));
  guard();
}

/** Lookup does not take a command or call a retry adapter. Only an account's
 * locally recorded original ID can be queried from this recovery screen. */
export async function checkOriginalBrowserReceipt(operationId: string) {
  if (!/^[a-zA-Z0-9_-]{16,100}$/.test(operationId)) throw new Error('invalid_operation_id');
  const { database, guard, lifetime } = scope();
  const meta = database.table('_cloudMeta');
  const queueNamespace = JSON.stringify([API_BASE_URL || location.origin, lifetime.account, 'server', 'interactive']);
  const [task, preference, resource, queued] = await meta.bulkGet(['task-command:', 'preferences-command:', 'resource-command:', `session-queue:${queueNamespace}:`].map(prefix => prefix + operationId));
  const item = queued?.record?.item;
  const taskOriginal = task?.command?.operationId === operationId || (item?.operationId ?? item?.id) === operationId;
  if (!taskOriginal && preference?.value?.request?.operationId !== operationId && resource?.value?.request?.operationId !== operationId) {
    const learning = await database.table('_learningCommands').where('operationId').equals(operationId).first();
    const history = await meta.bulkGet(['learning-discarded:', 'learning-completed:', 'resource-archived:', 'resource-completed:'].map(prefix => prefix + operationId));
    const archived = await database.table('_historyTransactions').get(`learning:${operationId}`);
    guard();
    if (!learning && !history.some(Boolean) && !archived && !readActiveLearningCommands(lifetime).some(row => row.operationId === operationId)) return 'notRecorded' as const;
  }
  guard();
  const { status } = await serverClient.originalReceipt(operationId, taskOriginal ? 'task' : 'command', lifetime.signal);
  guard();
  return status;
}

/** Export use-specific original inputs only. Mixed legacy rows and library
 * migration snapshots can contain credential settings; never export them here. */
export async function readBrowserDraftArchive() {
  const { database, guard, lifetime } = scope();
  const meta = database.table('_cloudMeta'), learning = database.table('_learningCommands');
  const history = database.table('_historyTransactions');
  const prefixes = ['learning-discarded:', 'resource-command:', 'handout-edit-draft:', 'session-queue:', 'task-command:', 'preferences-command:'];
  const rows = await database.transaction('r', [meta, learning, history, database.files, database._widgetStates], async () => {
    guard();
    const metadata = await meta.where('id').startsWithAnyOf(prefixes).toArray();
    const originals = metadata.filter(row => {
      if (row.id.startsWith('resource-command:')) return row.value?.protocol === 1;
      if (row.id.startsWith('session-queue:')) return row.record?.state && row.record.state !== 'accepted';
      if (row.id.startsWith('task-command:')) return typeof row.command?.epoch === 'string' && ['pending', 'uncertain'].includes(row.status);
      if (row.id.startsWith('preferences-command:')) return false;
      return true;
    });
    const ids = new Set<string>();
    for (const row of originals) {
      if (!row.id.startsWith('session-queue:') || !Array.isArray(row.record?.item?.attachments)) continue;
      // A historical server ID does not prove that the original still exists
      // remotely. Include any matching local Blob without following that ID.
      for (const file of row.record.item.attachments as ChatAttachment[]) if (file && typeof file.id === 'string') ids.add(file.id);
    }
    const files = (await database.files.bulkGet([...ids])).flatMap(row => row?.blob instanceof Blob ? [{ id: row.id, blob: row.blob }] : []);
    const learningHistory = (await history.where('id').startsWith('learning:').toArray()).filter(row => row.command?.operationId === row.transaction);
    const preferenceHistory = metadata.flatMap(row => {
      if (!row.id.startsWith('preferences-command:') || row.value?.legacy) return [];
      const request = row.value?.request as PreferencesCommand | undefined;
      if (typeof request?.epoch !== 'string' || typeof request.operationId !== 'string' || row.id !== `preferences-command:${request.operationId}` || !Array.isArray(request.changes)) return [];
      if (!request.changes.every(change => change && libraryPreferenceKeys.includes(change.key))) return [];
      return [{ operationId: request.operationId, epoch: request.epoch, changes: request.changes.map(({ key, value, expected }) => ({ key, value, expected })) }];
    });
    const widgetHistory = (await database._widgetStates.toArray()).filter(row => row.state != null);
    return { originals, files, learning: await learning.toArray(), learningHistory, preferenceHistory, widgetHistory };
  });
  const preferences = readCurrentPreferenceOriginals(lifetime);
  const value = await encodeRecoveryValue({ format: 'wangke-browser-drafts-v1', ...rows, preferences });
  guard();
  return { value, guard, lifetime };
}

export async function downloadBrowserDraftArchive() {
  const { value, guard, lifetime } = await readBrowserDraftArchive();
  guard();
  downloadRecoveryJson(JSON.stringify(value), 'wangke-browser-drafts', lifetime);
}
