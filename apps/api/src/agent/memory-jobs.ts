import type { DatabaseStore } from '../storage/database.js';

const defaults = { enabled: 1, tokenBudget: 10000, intervalSeconds: 86400, nextAt: 0, cursor: null } as const;
type MemoryJob = { enabled: number; tokenBudget: number; intervalSeconds: number; nextAt: number; cursor: string | null };

export function readMemoryJob(store: DatabaseStore, owner: string): MemoryJob {
  const row = store.statement('SELECT enabled,token_budget AS tokenBudget,interval_seconds AS intervalSeconds,next_at AS nextAt,cursor FROM bot_memory_jobs WHERE owner_id=?').get(owner) as MemoryJob | undefined;
  return row ?? { ...defaults };
}

export function seedMemoryJob(store: DatabaseStore, owner: string) {
  store.statement(`INSERT INTO bot_memory_jobs(owner_id,enabled,token_budget,interval_seconds) VALUES(?,1,?,?)
    ON CONFLICT(owner_id) DO NOTHING`).run(owner, defaults.tokenBudget, defaults.intervalSeconds);
}

export function seedMemoryJobs(store: DatabaseStore) {
  store.statement(`INSERT INTO bot_memory_jobs(owner_id,enabled,token_budget,interval_seconds)
    SELECT id,1,?,? FROM users WHERE NOT EXISTS (SELECT 1 FROM bot_memory_jobs WHERE owner_id=users.id)
    ON CONFLICT(owner_id) DO NOTHING`).run(defaults.tokenBudget, defaults.intervalSeconds);
}

export function saveMemoryJob(store: DatabaseStore, owner: string, value: { enabled: boolean; tokenBudget?: number; intervalSeconds?: number }) {
  const { enabled, tokenBudget = null, intervalSeconds = null } = value;
  // Leave the worker's cursor and schedule untouched, and retain any omitted settings.
  store.statement(`INSERT INTO bot_memory_jobs(owner_id,enabled,token_budget,interval_seconds)
    VALUES(?,?,COALESCE(?,?),COALESCE(?,?))
    ON CONFLICT(owner_id) DO UPDATE SET enabled=excluded.enabled,
      token_budget=COALESCE(?,bot_memory_jobs.token_budget),
      interval_seconds=COALESCE(?,bot_memory_jobs.interval_seconds)`)
    .run(owner, Number(enabled), tokenBudget, defaults.tokenBudget, intervalSeconds, defaults.intervalSeconds, tokenBudget, intervalSeconds);
}
