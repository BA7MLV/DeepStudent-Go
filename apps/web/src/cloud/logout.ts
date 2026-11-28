import { createElement } from 'react';
import { serverClient } from '../api/serverClient';
import { confirmDialog } from '../ui/feedback';
import i18n from '../i18n';
import { accountLifecycle } from '../client/account-lifecycle';
import { stopCloud } from './sync';
import { announceSessionEnded } from './session-boundary';
import { readPageOriginals, type PageOriginalKind } from '../client/page-originals';
import { readCurrentPreferenceOriginals } from './preferences';
import { LogoutReview } from './LogoutReview';
import { beginExitReview } from '../client/exit-review';

/** Logging out is not an instruction to submit outstanding edits. */
export async function logoutCloud(): Promise<void> {
  const lifetime = accountLifecycle.current();
  if (!lifetime) return;
  const release = beginExitReview(lifetime);
  if (!release) return;
  try {
    const counts = new Map<PageOriginalKind, number>();
    for (const { kind } of readPageOriginals(lifetime)) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    const volatile = counts.size || readCurrentPreferenceOriginals(lifetime).length;
    if (!await confirmDialog({
      headline: i18n.t('account.logoutTitle'), description: i18n.t('account.logoutHint'),
      renderBody: setConfirmBusy => createElement(LogoutReview, { counts, lifetime, setConfirmBusy }),
      confirmText: i18n.t(volatile ? 'account.logoutDiscardPage' : 'account.logout'), cancelText: i18n.t('account.stay'), danger: true,
    })) return;
    lifetime.assertCurrent();
    await serverClient.logout(lifetime.signal);
    lifetime.assertCurrent();
    announceSessionEnded();
    stopCloud();
  } finally { release(); }
}
