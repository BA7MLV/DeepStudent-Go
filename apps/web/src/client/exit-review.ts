import type { AccountLifetime } from './account-lifecycle';

const reviews = new WeakSet<AccountLifetime>();
const boundaries = new WeakMap<AccountLifetime, object>();

/** Hold new dispatches while deciding whether to leave and while revocation is
 * in flight. Receipt reads and work already accepted by the server are separate. */
export function beginExitReview(lifetime: AccountLifetime) {
  lifetime.assertCurrent();
  if (reviews.has(lifetime)) return;
  boundaries.set(lifetime, {});
  reviews.add(lifetime);
  return () => { reviews.delete(lifetime); };
}

export function isExitReviewOpen(lifetime?: AccountLifetime) {
  return !!lifetime && reviews.has(lifetime);
}

export function assertNotReviewingExit(lifetime: AccountLifetime) {
  if (isExitReviewOpen(lifetime)) throw new Error('client_exit_review_open');
}

/** An asynchronous dispatch cannot cross a review, even if it has closed by
 * the time the request reaches the transport. A later user action starts fresh. */
export function captureExitDispatch(lifetime: AccountLifetime) {
  const boundary = boundaries.get(lifetime), open = isExitReviewOpen(lifetime);
  return () => !open && !isExitReviewOpen(lifetime) && boundaries.get(lifetime) === boundary;
}

export function captureExitSave(lifetime: AccountLifetime) {
  if (!isExitReviewOpen(lifetime)) throw new Error('client_exit_review_closed');
  const boundary = boundaries.get(lifetime);
  return () => isExitReviewOpen(lifetime) && boundaries.get(lifetime) === boundary;
}
