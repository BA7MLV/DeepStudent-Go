import type { DatabaseStore } from '../storage/database.js';
import { ProjectError } from './files.js';

export function projectWriteGenerationMatches(store: DatabaseStore, epoch: string | string[] | undefined) {
  if (typeof epoch !== 'string' || !epoch) return false;
  const current = store.statement("SELECT value FROM app_state WHERE key='records-epoch'").get() as { value: string } | undefined;
  return current?.value === epoch;
}

export function assertProjectWriteGeneration(store: DatabaseStore, epoch: string | string[] | undefined) {
  if (!projectWriteGenerationMatches(store, epoch)) throw new ProjectError('records_generation_changed', 409);
}

export function commitProjectWrite<T>(store: DatabaseStore, epoch: string | string[] | undefined, write: () => T): T {
  return store.db.transaction(() => {
    // The epoch check and all synchronous SQL/filesystem changes share the
    // writer lock. A separate store cannot rotate the epoch between them.
    assertProjectWriteGeneration(store, epoch);
    return write();
  }).immediate();
}
