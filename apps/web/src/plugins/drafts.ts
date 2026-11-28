import type { AccountLifetime } from '../client/account-lifecycle';
import { registerPageOriginals } from '../client/page-originals';

type DraftKind = 'pluginDraft' | 'quizDraft';
type Draft = { kind: DraftKind; serialized: string };
const originals = new WeakMap<AccountLifetime, Map<string, Draft>>();
const selections = new WeakMap<AccountLifetime, Map<string, number>>();

export function readPluginDraft(lifetime: AccountLifetime | undefined, key: string) {
  return lifetime?.current() ? originals.get(lifetime)?.get(key)?.serialized : undefined;
}

export function writePluginDraft(lifetime: AccountLifetime, key: string, kind: DraftKind, serialized: string) {
  lifetime.assertCurrent();
  let drafts = originals.get(lifetime);
  if (!drafts) {
    const owned = new Map<string, Draft>();
    originals.set(lifetime, owned);
    lifetime.own(() => { owned.clear(); originals.delete(lifetime); });
    registerPageOriginals(lifetime, () => [...owned].map(([key, { kind, serialized }]) => ({
      kind, key, input: { data: JSON.parse(serialized) },
    })));
    drafts = owned;
  }
  // An explicit clear (e.g. a plugin confirmed its server save) removes only
  // this page's copy. Historic sessionStorage entries are not part of this store.
  if (serialized === 'null' || kind === 'quizDraft' && serialized === '{}') drafts.delete(key);
  else drafts.set(key, { kind, serialized });
}

/** Selection is a view pointer, not a recoverable answer or a learning record. */
export function readPluginNumberDraft(lifetime: AccountLifetime | undefined, key: string) {
  return lifetime?.current() ? selections.get(lifetime)?.get(key) : undefined;
}

export function writePluginNumberDraft(lifetime: AccountLifetime | undefined, key: string, value: number) {
  if (!lifetime?.current() || !Number.isSafeInteger(value) || value <= 0) return;
  let rows = selections.get(lifetime);
  if (!rows) {
    rows = new Map();
    selections.set(lifetime, rows);
    lifetime.own(() => { selections.delete(lifetime); });
  }
  rows.set(key, value);
}
