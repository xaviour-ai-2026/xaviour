/**
 * Reconciliation tests — generic resolution relationships on synthetic mail.
 * Run: pnpm test:reconcile. No Gmail, no network, no cache writes.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessageMetadata } from "../google/gmail";
import type { ActionableFamily } from "./actionables";
import { reconcileActionable, reconcileReply, refTokens } from "./reconcile";

let n = 0;
function msg(p: Partial<MessageMetadata> & { subject: string; receivedAt: string }): MessageMetadata {
  n++;
  return {
    id: p.id ?? `m${n}`, threadId: p.threadId ?? `t${n}`, fromName: p.fromName ?? "Vendor", fromEmail: p.fromEmail ?? "support@vendor.example",
    subject: p.subject, receivedAt: p.receivedAt, inInbox: true, unread: false, sentByMe: p.sentByMe ?? false,
    hasListUnsubscribe: false, isFromNoReply: true, labelIds: [],
  };
}
function fam(primary: MessageMetadata, actionFamily: string, context: MessageMetadata[] = []): ActionableFamily {
  return { familyKey: `${primary.fromEmail}|${actionFamily}|`, fromEmail: primary.fromEmail, sender: primary.fromName, actionFamily, resource: "", primary, context, state: "needs_action", history: [] };
}

test("refTokens reads booking/invoice/deposit ids case-insensitively and skips verbs", () => {
  const t = refTokens("Action Required: Payment failed for deposit #1000033 on booking #y00xyz2");
  assert.equal(t.get("deposit"), "1000033");
  assert.equal(t.get("booking"), "y00xyz2");
  assert.equal(refTokens("Booking confirmed").size, 0);
  assert.equal(refTokens("Your order has shipped").size, 0);
});

test("failed payment → later payment in the same thread = confirmed", () => {
  const fail = msg({ subject: "Payment failed for invoice #100", receivedAt: "2026-08-10T10:00:00Z", threadId: "th" });
  const ok = msg({ subject: "Payment received for invoice #100", receivedAt: "2026-08-10T12:00:00Z", threadId: "th" });
  const r = reconcileActionable(fam(fail, "payment_failed"), [fail, ok]);
  assert.ok(r); assert.equal(r.strength, "confirmed"); assert.equal(r.relation, "thread");
});

test("shared reference token across threads = confirmed", () => {
  const fail = msg({ subject: "Payment failed for invoice #100", receivedAt: "2026-08-10T10:00:00Z" });
  const ok = msg({ subject: "Receipt for invoice #100", receivedAt: "2026-08-11T12:00:00Z" });
  const r = reconcileActionable(fam(fail, "payment_failed"), [fail, ok]);
  assert.ok(r); assert.equal(r.strength, "confirmed"); assert.equal(r.relation, "resource");
});

test("a single success for a DIFFERENT invoice does not clear the failed one", () => {
  const fail = msg({ subject: "Payment failed for invoice #100", receivedAt: "2026-08-10T10:00:00Z" });
  const other = msg({ subject: "Payment received for invoice #101", receivedAt: "2026-08-11T12:00:00Z" });
  assert.equal(reconcileActionable(fam(fail, "payment_failed"), [fail, other]), null);
});

test("KOBU shape: failed deposit, then new booking confirmed + paid twice, no further failure = likely/superseded", () => {
  const fail = msg({ subject: "Action Required: Payment failed for deposit #1000033 on booking #y00xyz2", receivedAt: "2026-08-15T23:04:29Z" });
  const conf = msg({ subject: "Booking confirmed", receivedAt: "2026-08-15T23:07:13Z" });
  const dep = msg({ subject: "Payment for deposit #1000042 on booking #k00abc1", receivedAt: "2026-08-15T23:07:26Z" });
  const inv = msg({ subject: "Payment for invoice #1000997 on booking #k00abc1", receivedAt: "2026-08-16T21:21:21Z" });
  const r = reconcileActionable(fam(fail, "payment_failed"), [fail, conf, dep, inv]);
  assert.ok(r); assert.equal(r.strength, "likely"); assert.equal(r.superseded, true); assert.equal(r.evidence.length, 3);
});

test("a NEWER failure after the success keeps it actionable", () => {
  const fail = msg({ subject: "Payment failed for invoice #100", receivedAt: "2026-08-10T10:00:00Z", threadId: "th" });
  const ok = msg({ subject: "Payment received for invoice #100", receivedAt: "2026-08-10T12:00:00Z", threadId: "th" });
  const again = msg({ subject: "Payment failed for invoice #100", receivedAt: "2026-08-12T12:00:00Z", threadId: "th" });
  // Family primary is the newest notice — the success predates it, so nothing is "later".
  assert.equal(reconcileActionable(fam(again, "payment_failed", [fail]), [fail, ok, again]), null);
});

test("sender-only success older than the 14-day window is ignored", () => {
  const fail = msg({ subject: "Your payment is overdue", receivedAt: "2026-06-01T10:00:00Z" });
  const ok = msg({ subject: "Payment received", receivedAt: "2026-07-01T10:00:00Z" });
  assert.equal(reconcileActionable(fam(fail, "past_due_invoice"), [fail, ok]), null);
});

test("codes, reminders and cancellations are never resolutions", () => {
  const fail = msg({ subject: "Payment failed for invoice #100", receivedAt: "2026-08-10T10:00:00Z", threadId: "th" });
  const code = msg({ subject: "Your payment confirmation code", receivedAt: "2026-08-10T11:00:00Z", threadId: "th" });
  const cancel = msg({ subject: "Your booking has been cancelled", receivedAt: "2026-08-10T11:30:00Z", threadId: "th" });
  assert.equal(reconcileActionable(fam(fail, "payment_failed"), [fail, code, cancel]), null);
});

test("account deletion has no loose resolution vocabulary — a generic 'confirmed' mail does not clear it", () => {
  const del = msg({ subject: "Your account will be deleted on Sept 1", receivedAt: "2026-08-10T10:00:00Z" });
  const other = msg({ subject: "Order confirmed", receivedAt: "2026-08-11T10:00:00Z" });
  assert.equal(reconcileActionable(fam(del, "account_deletion"), [del, other]), null);
});

test("credential expiry → later 'new API key created' from the same sender = likely", () => {
  const exp = msg({ subject: "Your API key ‘prod’ expires in 7 days", receivedAt: "2026-08-10T10:00:00Z" });
  const renewed = msg({ subject: "New API key created", receivedAt: "2026-08-11T10:00:00Z" });
  const r = reconcileActionable(fam(exp, "credential_expiry"), [exp, renewed]);
  assert.ok(r); assert.equal(r.strength, "likely");
});

test("reply reconciliation: my later message in the thread = answered; earlier one does not count", () => {
  const theirs = msg({ subject: "Can you confirm?", receivedAt: "2026-08-10T10:00:00Z", threadId: "th", fromEmail: "a@person.example" });
  const mineBefore = msg({ subject: "Re: Can you confirm?", receivedAt: "2026-08-09T10:00:00Z", threadId: "th", sentByMe: true });
  assert.equal(reconcileReply(theirs, [theirs, mineBefore]), null);
  const mineAfter = msg({ subject: "Re: Can you confirm?", receivedAt: "2026-08-10T11:00:00Z", threadId: "th", sentByMe: true });
  assert.equal(reconcileReply(theirs, [theirs, mineBefore, mineAfter])?.id, mineAfter.id);
});

// ── Lifecycle reopen (actionables.effectiveState) ───────────────────────────
import { effectiveState } from "./actionables";

test("a family marked resolved/waiting reopens only when a NEWER notice arrives; ignored never reopens", () => {
  const decided = { state: "resolved" as const, changedAt: "2026-08-18T20:00:00Z" };
  // Same primary as when the user decided → stays resolved.
  assert.deepEqual(effectiveState(decided, "2026-08-15T23:04:29Z"), { state: "resolved", reopened: false });
  // A newer KOBU failure after the decision → needs_action, flagged reopened.
  assert.deepEqual(effectiveState(decided, "2026-08-19T09:00:00Z"), { state: "needs_action", reopened: true });
  assert.deepEqual(effectiveState({ state: "waiting", changedAt: "2026-08-18T20:00:00Z" }, "2026-08-19T09:00:00Z"), { state: "needs_action", reopened: true });
  assert.deepEqual(effectiveState({ state: "ignored", changedAt: "2026-08-18T20:00:00Z" }, "2026-08-19T09:00:00Z"), { state: "ignored", reopened: false });
  // Snooze auto-expires.
  const now = Date.parse("2026-08-22T00:00:00Z");
  assert.equal(effectiveState({ state: "snoozed", changedAt: "2026-08-18T20:00:00Z", snoozedUntil: "2026-08-21T20:00:00Z" }, "2026-08-15T23:04:29Z", now).state, "needs_action");
  assert.equal(effectiveState({ state: "snoozed", changedAt: "2026-08-18T20:00:00Z", snoozedUntil: "2026-08-23T20:00:00Z" }, "2026-08-15T23:04:29Z", now).state, "snoozed");
  assert.equal(effectiveState(undefined, "2026-08-15T23:04:29Z").state, "needs_action");
});
