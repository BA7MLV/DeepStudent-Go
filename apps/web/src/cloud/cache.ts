import Dexie, { type DBCoreTransaction } from 'dexie';
import { CLOUD_TABLES, type CloudMutation } from '@wangke/contracts/cloud';
import { cloudTransaction } from './transactions';

const cloudApplyTransactions = new WeakSet<DBCoreTransaction>();
export interface OutboxRow extends CloudMutation { sequence?: number; transaction: string; executorTaskId?: string }

/** The account database contains retired tables, never an active read model. */
export function installCloudCache(database: Dexie) {
  database.use({
    stack: 'dbcore', name: 'server-projection-only', level: -1,
    create: core => ({ ...core, table(name) {
      const table = core.table(name);
      if (!Object.hasOwn(CLOUD_TABLES, name)) return table;
      return { ...table, mutate(request) {
        if (!cloudApplyTransactions.has(request.trans)) throw new Error('cloud_projection_read_only');
        return table.mutate(request);
      } };
    } }),
  });
}
/** Only explicit cleanup uses this in production; legacy fixtures also use it
 * to plant old rows in the historical namespace. */
export function markCloudApply() {
  const transaction = Dexie.currentTransaction as unknown as { idbtrans: DBCoreTransaction };
  cloudApplyTransactions.add(transaction.idbtrans);
}

// Deliberately independent of CLOUD_TABLES: a new or unclassified table is
// not disposable by default. In particular files may hold the only Blob.
const retiredProjections = [
  'videos', 'folders', 'courseFiles', 'segments', 'subtitleTracks', 'frames', 'covers',
  'materialBlocks', 'materialInk', 'handouts', 'cards', 'skills', 'skillRefs', 'studyDays',
  'comments', 'danmakus', 'chats', 'chatSessions', 'preferences',
];

function isProjectionMeta(row: { id?: string; value?: object | string | number | boolean | null }) {
  // Even a known ID does not allow dropping opaque fields added by old code.
  if (Object.keys(row).length !== 2 || !Object.hasOwn(row, 'id') || !Object.hasOwn(row, 'value')) return false;
  const { id, value } = row;
  if (id === 'records-epoch') return typeof value === 'string' && !!value;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return false;
  if (id === 'cursor') return true;
  const match = /^revision:([^:]+):(.+)$/.exec(id ?? '');
  if (!match || !retiredProjections.includes(match[1])) return false;
  try {
    const key: string | number | object | boolean | null = JSON.parse(match[2]);
    return (typeof key === 'string' || typeof key === 'number') && JSON.stringify(key) === match[2];
  } catch { return false; }
}

/** Only for explicit cache cleanup. No account activation, record head, or
 * tombstone opens/rewrites old tables, even when the same key now exists. */
export function clearLegacyProjectionCaches(database: Dexie, guard: () => void) {
  const tables = [...retiredProjections, '_projectionStage', '_fileCache', '_fileCacheMeta'].map(name => database.table(name));
  const meta = database.table('_cloudMeta');
  return cloudTransaction(database, [...tables, meta], async () => {
    guard();
    markCloudApply();
    for (const table of tables) await table.clear();
    // Scan only recognized projection keys, not mixed journals or attachment
    // originals. A malformed matching prefix isn't proof of a cache entry.
    await meta.where('id').startsWithAnyOf(retiredProjections.map(name => `revision:${name}:`)).filter(isProjectionMeta).delete();
    const scalars = ['cursor', 'records-epoch'];
    const known = (await meta.bulkGet(scalars)).filter(row => row && isProjectionMeta(row));
    if (known.length) await meta.bulkDelete(known.map(row => row.id));
    guard();
  });
}
