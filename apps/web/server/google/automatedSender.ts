/**
 * automatedSender.ts — ONE rule for "this address is a machine, not a person" (2026-09-11).
 * Before this the Gmail adapter recognised only no-reply/notification style addresses while the
 * indexer had a broader list of company local-parts; the classifier used the narrow one, so real
 * airline/booking senders (service@, bookings@, automated@) could never become travel signals.
 * Header-only and deterministic: no body text, no network, no learning.
 */

/** Company mailbox local-parts — automated even without a List-Unsubscribe header. */
export const AUTOMATED_LOCALPART_RE = /^(no-?reply|do-?not-?reply|donotreply|automated|auto|bookings?|reservations?|tickets?|info|support|hello|team|news|offers?|marketing|updates?|alerts?|notif(y|ications?)|confirm(ation)?s?|digest|care|service|contact|billing|receipts?|mailer|newsletter|feedback|survey|community|admin|accounts?)([._+-]|$)/i;

/** Anywhere in the address: the classic relay names. */
const AUTOMATED_ANYWHERE_RE = /no-?reply|do-?not-?reply|notification|mailer|newsletter/i;

export function isAutomatedSender(email: string): boolean {
  const e = email.trim().toLowerCase();
  if (AUTOMATED_ANYWHERE_RE.test(e)) return true;
  const local = e.split("@")[0] ?? "";
  return AUTOMATED_LOCALPART_RE.test(local);
}
