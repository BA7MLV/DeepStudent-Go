import type { BotAttachment } from '@wangke/contracts';
import type { AccountLifetime } from './account-lifecycle';
import { registerPageOriginals } from './page-originals';

interface BotSendOriginal {
  epoch: string;
  threadId: string;
  projectId?: string;
  text: string;
  request: {
    clientNonce: string;
    content: string;
    kind: 'text' | 'attachment';
    target?: { kind: 'run' | 'question'; runId?: string; questionId?: string };
  };
  files: { id: string; file: File; uploaded?: BotAttachment }[];
}

const attempts = new WeakMap<AccountLifetime, Map<string, BotSendOriginal & { state: 'inflight' | 'unconfirmed' }>>();

/** Preserve the first original even if the composer is cleared, edited or
 * unmounted before an acknowledgement. This registry cannot dispatch. */
export function trackBotSend(lifetime: AccountLifetime, original: BotSendOriginal) {
  lifetime.assertCurrent();
  let active = attempts.get(lifetime);
  if (!active) {
    const records = new Map<string, BotSendOriginal & { state: 'inflight' | 'unconfirmed' }>();
    registerPageOriginals(lifetime, () => Array.from(records, ([key, input]) => ({ kind: 'botSend', key, input })));
    lifetime.own(() => { records.clear(); attempts.delete(lifetime); });
    attempts.set(lifetime, active = records);
  }
  const records = active, id = original.request.clientNonce;
  const prior = records.get(id);
  const next = { ...(prior ?? original), state: 'inflight' } as const;
  records.set(id, next);
  return (confirmed: boolean) => {
    if (!lifetime.current() || records.get(id) !== next) return;
    if (confirmed) records.delete(id);
    else records.set(id, { ...next, state: 'unconfirmed' });
  };
}
