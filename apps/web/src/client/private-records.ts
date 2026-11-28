import type { ProjectionTable, RuntimeRecord, RuntimeJson } from '@wangke/contracts/client-runtime';
import type { ClientRuntime } from '@wangke/client-core';
import { cloud } from '../cloud/state';
import { accountLifecycle, type AccountLifetime } from './account-lifecycle';
import { isCurrentServerRuntime, serverRuntime } from './bootstrap';
import { dataGeneration, generationChanged } from './data-generation';
import { currentRecordHead, readRecordHead } from './record-head';

interface RecordKey { table: ProjectionTable; key: string | number }
const observed = new WeakMap<object, RecordKey & { lifetime: AccountLifetime; epoch: string; revision: number }>();

/** The CAS revision belongs to the particular value the editor saw, not the latest read of its key. */
export function privateRecordRevision(value: object | null, key: RecordKey, lifetime: AccountLifetime) {
  const base = value && observed.get(value);
  if (!base || base.table !== key.table || base.key !== key.key) return undefined;
  if (base.lifetime !== lifetime) throw new Error('client_account_changed');
  if (base.epoch !== dataGeneration(lifetime)) throw new Error(generationChanged);
  return base.revision;
}

function recordScope() {
  const lifetime = accountLifecycle.current();
  if (!lifetime || !cloud.enabled || cloud.userId !== lifetime.account) throw new Error('client_unauthenticated');
  return lifetime;
}

// Only overlapping exact reads share publication evidence; do not keep rows or
// a growing revision index for keys in closed views. WS can also publish to an
// active exact read without becoming its fallback data source.
interface Publication { epoch: string; revision: number }
interface PointFence { readers: number; latest?: Publication }
const pointReaders = new WeakMap<ClientRuntime, Map<string, PointFence>>();
const pointId = ({ table, key }: { table: string; key: RecordKey['key'] }) => JSON.stringify([table, key]);
const physicallyMissing = (row: RuntimeRecord) => row.value === null && row.revision === 0;

function publishPoint(fence: PointFence, epoch: string, record: RuntimeRecord) {
  if (fence.latest?.epoch !== epoch || fence.latest.revision !== record.revision) fence.latest = { epoch, revision: record.revision };
}

async function readPointKeys(keys: readonly RecordKey[], lifetime: AccountLifetime, verifyHead: boolean) {
  const runtime = await serverRuntime(lifetime.account);
  const guard = () => {
    lifetime.assertCurrent();
    if (!cloud.enabled || cloud.userId !== lifetime.account || !isCurrentServerRuntime(runtime)) throw new Error('client_account_changed');
  };
  guard();
  let active = pointReaders.get(runtime);
  if (!active) { active = new Map(); pointReaders.set(runtime, active); }
  const fences = keys.map(key => {
    const id = pointId(key);
    let fence = active.get(id);
    if (!fence) { fence = { readers: 0 }; active.set(id, fence); }
    fence.readers++;
    return { id, fence, before: fence.latest };
  });
  try {
    const head = verifyHead ? await readRecordHead(runtime, guard) : currentRecordHead(runtime);
    const records: RuntimeRecord[] = [];
    let epoch = verifyHead ? head?.epoch : undefined;
    for (let offset = 0; offset < keys.length; offset += 100) {
      const batch = keys.slice(offset, offset + 100);
      const { value } = await runtime.read({ kind: 'recordKeys', keys: batch });
      guard();
      const snapshot = decodePrivateRecords(batch, value, lifetime);
      if (epoch !== undefined && snapshot.epoch !== epoch) throw new Error(generationChanged);
      epoch = snapshot.epoch;
      records.push(...snapshot.records);
    }
    if (epoch === undefined) throw new Error('invalid_record_keys');
    if (verifyHead && head && (keys.length > 100 || records.some(physicallyMissing))) {
      const verified = await readRecordHead(runtime, guard);
      if (verified.epoch !== epoch) throw new Error(generationChanged);
      if (verified.version !== head.version) throw new Error('collection_snapshot_changed');
    }
    const latestHead = currentRecordHead(runtime);
    if (latestHead && latestHead.epoch !== epoch) {
      // If the data generation changed while the read was pending, never
      // publish that delayed response. A new generation seen by a point read
      // before the WS notification can be confirmed by a fresh head instead.
      if (verifyHead || latestHead.epoch !== head?.epoch) throw new Error(generationChanged);
      if ((await readRecordHead(runtime, guard)).epoch !== epoch) throw new Error(generationChanged);
    }
    guard();
    for (let index = 0; index < records.length; index++) {
      const record = records[index], { fence, before } = fences[index];
      const latest = fence.latest;
      if (!latest || latest.epoch !== epoch) continue;
      // Physical absence has no durable record revision. If it raced another
      // publisher, refuse both an unproven deletion and an old resurrection.
      const missing = physicallyMissing(record);
      if (missing ? latest !== before && latest.revision !== 0 : latest.revision > record.revision || latest !== before && latest.revision === 0)
        throw new Error('collection_snapshot_changed');
    }
    for (let index = 0; index < records.length; index++) publishPoint(fences[index].fence, epoch, records[index]);
    return { epoch, records };
  } finally {
    for (const { id, fence } of fences) if (--fence.readers === 0) active.delete(id);
  }
}

/** Keep related keys (including tombstones) in one authoritative snapshot. */
export async function readPrivateRecordSnapshot(keys: readonly RecordKey[]) {
  if (!keys.length || keys.length > 100) throw new Error('invalid_record_keys');
  return readPointKeys(keys, recordScope(), false);
}

export async function readPrivateRecords<const T extends readonly RecordKey[]>(keys: T): Promise<{ [I in keyof T]: RuntimeRecord['value'] }> {
  return (await readPrivateRecordSnapshot(keys)).records.map(row => row.value) as { [I in keyof T]: RuntimeRecord['value'] };
}

function decodePrivateRecords(keys: readonly RecordKey[], value: RuntimeJson, lifetime: AccountLifetime) {
  const object = (row: RuntimeJson) => row !== null && typeof row === 'object' && !Array.isArray(row) ? row : undefined;
  const response = object(value);
  if (typeof response?.epoch !== 'string' || !response.epoch || !Array.isArray(response.records) || response.records.length !== keys.length) throw new Error('protocol_record_keys');
  const epoch = response.epoch;
  const records = response.records.map((item, i): RuntimeRecord => {
    const row = object(item);
    if (!row || row.table !== keys[i].table || row.key !== keys[i].key || typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 0 || row.value !== null && !object(row.value)) throw new Error('protocol_record_keys');
    const value = object(row.value);
    if (value) observed.set(value, { ...keys[i], lifetime, epoch, revision: row.revision });
    return { ...keys[i], revision: row.revision, value: value ?? null };
  });
  return { epoch, records };
}

/** A bounded wait for a specific authoritative value, never for an IndexedDB write. */
export async function waitPrivateRecord<T>(table: ProjectionTable, key: RecordKey['key'], matches: (row: T | undefined) => boolean, signal: AbortSignal): Promise<boolean> {
  const lifetime = accountLifecycle.current();
  if (!lifetime || !cloud.enabled || cloud.userId !== lifetime.account) throw new Error('client_unauthenticated');
  signal.throwIfAborted();
  const runtime = await serverRuntime(lifetime.account);
  lifetime.assertCurrent();
  signal.throwIfAborted();
  if (!isCurrentServerRuntime(runtime)) throw new Error('client_account_changed');
  const keys = [{ table, key }];
  const request = { kind: 'recordKeys', keys } as const;
  const model = runtime.recordKeys(request);
  const release = model.acquire();
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const finish = (found: boolean) => { cleanup(); resolve(found); };
      const fail = (error: Error) => { cleanup(); reject(error); };
      const current = AbortSignal.any([signal, lifetime.signal, runtime.signal]);
      const abort = () => fail(current.reason);
      const inspect = () => {
        try {
          current.throwIfAborted();
          const snapshot = model.getSnapshot();
          if (snapshot.status === 'error') throw new Error(snapshot.error ?? 'record_unavailable');
          if (snapshot.status === 'ready' && snapshot.data !== undefined) {
            const { epoch, records: [record] } = decodePrivateRecords(keys, snapshot.data, lifetime);
            const head = currentRecordHead(runtime);
            if (head && head.epoch !== epoch) return;
            const point = pointReaders.get(runtime)?.get(pointId(keys[0]));
            if (point?.latest?.epoch === epoch && record.revision > 0 && point.latest.revision > record.revision) return;
            if (point) publishPoint(point, epoch, record);
            if (matches(record.value === null ? undefined : record.value as T)) finish(true);
          }
        } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
      };
      const off = model.subscribe(inspect);
      const timer = setTimeout(() => finish(false), 15_000);
      const cleanup = () => { clearTimeout(timer); off(); current.removeEventListener('abort', abort); };
      current.addEventListener('abort', abort, { once: true });
      inspect();
    });
  } finally { release(); runtime.evictRecordKeys(request); }
}

export async function readPrivateRecord<T>(table: ProjectionTable, key: RecordKey['key']): Promise<T | undefined> {
  return (await readPrivateRecords([{ table, key }]))[0] as T | null ?? undefined;
}

/** Exact-key return order (including duplicates/missing keys) is caller-owned. */
export async function readPrivateRecordKeys<T>(table: ProjectionTable, keys: readonly RecordKey['key'][]): Promise<(T | undefined)[]> {
  if (!keys.length) return [];
  const lifetime = recordScope(), unique = [...new Set(keys)];
  const { records } = await readPointKeys(unique.map(key => ({ table, key })), lifetime, true);
  lifetime.assertCurrent();
  const values = new Map(records.map(row => [row.key, row.value === null ? undefined : row.value as T]));
  return keys.map(key => values.get(key));
}

/** For explicit multi-row edits that may exceed the exact-key request limit. */
export async function readPrivateRecordSet<T>(table: ProjectionTable, keys: readonly RecordKey['key'][]): Promise<T[]> {
  const unique = [...new Set(keys)];
  if (unique.length <= 100) {
    if (!unique.length) return [];
    const snapshot = await readPrivateRecordSnapshot(unique.map(key => ({ table, key })));
    return snapshot.records.flatMap(row => row.value === null ? [] : [row.value as T]);
  }
  return (await readPrivateRecordKeys<T>(table, unique)).filter((row): row is T => row !== undefined);
}
