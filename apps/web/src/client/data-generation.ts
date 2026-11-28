import type { AccountLifetime } from './account-lifecycle';

const generations = new WeakMap<AccountLifetime, string>();
export const generationChanged = 'records_generation_changed';

export function pinDataGeneration(lifetime: AccountLifetime, epoch: string) {
  lifetime.assertCurrent();
  if (epoch && !generations.has(lifetime)) generations.set(lifetime, epoch);
}

export function hasDataGeneration(lifetime: AccountLifetime) {
  return lifetime.current() && generations.has(lifetime);
}

/** Reads/reconnects must never replace the generation of an open editor. */
export function dataGeneration(lifetime: AccountLifetime) {
  lifetime.assertCurrent();
  const epoch = generations.get(lifetime);
  if (!epoch) throw new Error(generationChanged);
  return epoch;
}
