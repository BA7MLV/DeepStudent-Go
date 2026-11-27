import { create } from 'zustand';
import type { CloudConfig, ModelRef, TaskModelSelection } from '@wangke/contracts/cloud';
import { cloud } from '../cloud/state';

export const taskModelKey = (session: number | string | null, botDraft?: string) => JSON.stringify([cloud.userId, typeof session, session, botDraft]);
export const useTaskModel = create<{ choices: Record<string, TaskModelSelection>; set(key: string, value?: TaskModelSelection): void }>(set => ({
  choices: {}, set: (key, value) => set(state => {
    const choices = { ...state.choices };
    if (value) choices[key] = value; else delete choices[key];
    return { choices };
  }),
}));
export const taskModelChoice = (session: number | string | null, botDraft?: string) => useTaskModel.getState().choices[taskModelKey(session, botDraft)];

// The local choice store is only for drafts without a server conversation ID.
const pending = new Map<string, Promise<void>>();
export function waitForModelSave(session: number | string) {
  return pending.get(taskModelKey(session));
}

export async function saveConversationModel(session: number | string, expected: TaskModelSelection | null, value: TaskModelSelection | null) {
  const owner = cloud.userId, key = taskModelKey(session);
  if (pending.has(key)) throw new Error('session_model_save_in_progress');
  const request = (async () => {
    const { serverRuntime, isCurrentServerRuntime } = await import('../client/bootstrap');
    const runtime = await serverRuntime(owner);
    if (owner !== cloud.userId || !isCurrentServerRuntime(runtime)) throw new Error('client_account_changed');
    await runtime.delegation(typeof session === 'number' ? { action: 'session.default', sessionId: session, expected, value } : { action: 'bot.default', threadId: session, expected, value });
    if (owner !== cloud.userId || !isCurrentServerRuntime(runtime) || runtime.signal.aborted) throw new Error('client_account_changed');
  })();
  pending.set(key, request);
  try { await request; }
  finally { if (pending.get(key) === request) pending.delete(key); }
}

type Purpose = 'chat' | 'bot';
type Defaults = { owner: string; main?: ModelRef; routes: Partial<Record<Purpose, Record<string, ModelRef>>> };
export const useTaskModelDefaults = create<{ defaults: Defaults | null }>(() => ({ defaults: null }));

/** Legacy conversation presets still resolve to their first enabled model. */
export function applyTaskModelDefaults(owner: string, config: CloudConfig) {
  const routes: Defaults['routes'] = {};
  const chatProviders = config.providers.filter(p => p.serves.includes('chat')).map(p => p.id);
  for (const purpose of ['chat', 'bot'] as const) {
    routes[purpose] = Object.fromEntries((config.modelPresets ?? []).filter(p => p.purposes.includes(purpose)).flatMap(p => {
      const enabled = p.candidates.filter(c => c.enabled !== false);
      // Admission validates every enabled candidate before choosing the primary.
      return enabled.length && enabled.every(c => chatProviders.includes(c.ref.providerId)) ? [[p.id, enabled[0].ref]] : [];
    }));
  }
  const main = config.llmModel.model && chatProviders.includes(config.llmModel.providerId) ? config.llmModel : undefined;
  useTaskModelDefaults.setState({ defaults: { owner, main, routes } });
}

export function conversationModelRef(defaults: Defaults | null, owner: string, purpose: Purpose, session: TaskModelSelection | null) {
  if (session?.modelRef) return session.modelRef;
  if (!defaults || defaults.owner !== owner) return undefined;
  if (!session) return defaults.main;
  const id = session.presetId;
  return id && Object.hasOwn(defaults.routes[purpose] ?? {}, id) ? defaults.routes[purpose]?.[id] : undefined;
}
