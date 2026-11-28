import type { AccountLifetime } from './account-lifecycle';

export type PageOriginalKind = 'bot' | 'botDraftSave' | 'botSend' | 'assistant' | 'qa' | 'artifact' | 'courseChatQueued' | 'courseChatSend' | 'taskAdmission' | 'handoutDraft' | 'handoutQueuedSave' | 'handoutSave' | 'pluginDraft' | 'quizDraft' | 'learningQueued' | 'learningUnconfirmed' | 'learningConflict' | 'learningReceipt' | 'studyTime' | 'editorDraftSave'
  | 'resourceQueued' | 'resourceUnconfirmed' | 'resourceConflict' | 'resourceFailed';
export type PageOriginal = { kind: PageOriginalKind; key: string; input: object; save?: () => Promise<void> };
type Reader = () => PageOriginal[];
const readers = new WeakMap<AccountLifetime, Set<Reader>>();

/** Readers expose committed UI state only when the user reviews an exit or
 * exports. No copies of inputs, attachments or credentials are stored here. */
export function registerPageOriginals(lifetime: AccountLifetime, read: Reader) {
  lifetime.assertCurrent();
  let active = readers.get(lifetime);
  if (!active) {
    active = new Set();
    readers.set(lifetime, active);
  }
  const group = active;
  group.add(read);
  const forget = lifetime.own(() => { group.delete(read); });
  return () => { forget(); group.delete(read); };
}

export function readPageOriginals(lifetime: AccountLifetime) {
  lifetime.assertCurrent();
  return [...(readers.get(lifetime) ?? [])].flatMap(read => read());
}
