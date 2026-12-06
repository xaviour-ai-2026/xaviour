/**
 * Tidy decision engine tests — the five production validation classes through
 * decide() (semantics → policy), plus user-rule primacy and learn gating.
 * Pure: no Gmail, no Bedrock, no disk (profile lookup is bypassed via ctx).
 * Run: pnpm test:tidy
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessageMetadata } from "../google/gmail";
import { decide, type Context } from "./decision";
import { mapPolicy } from "./policy";
import { describe as describeMsg } from "./semantics";

const NOW = Date.now();
const daysAgo = (d: number) => new Date(NOW - d * 864e5).toISOString();
const meta = (p: Partial<MessageMetadata> & { id: string; fromEmail: string; subject: string; receivedAt: string }): MessageMetadata => ({
  threadId: `t-${p.id}`, fromName: "", inInbox: true, unread: false, sentByMe: false, hasListUnsubscribe: false, isFromNoReply: false, labelIds: [], ...p,
});
const ctx = (over: Partial<Context> = {}): Context => ({ myThreads: new Set(), sentToDomains: new Set(), senderCount: 0, profile: undefined, ...over });

test("1. obvious noise: recurring bulk promotion, ≥7d, no relationship → HIGH safe_noise (reversible archive)", () => {
  const m = meta({ id: "n1", fromEmail: "news@fashionstore.example", fromName: "Fashion Store", subject: "FLASH SALE — 40% off everything, last chance!", receivedAt: daysAgo(12), hasListUnsubscribe: true, labelIds: ["CATEGORY_PROMOTIONS"] });
  const d = decide(m, "safe_noise", ctx({ senderCount: 14 }));
  assert.equal(d.confidence, "high");
  assert.equal(d.destination, "safe_noise");
  assert.ok(d.supporting >= 3 && d.opposing === 0);
});

test("2. ordinary reference record: settled receipt from an automated merchant → HIGH reference (kept searchable); a record proposed as noise is redirected, never filed as noise", () => {
  const m = meta({ id: "r1", fromEmail: "receipts@coffeeshop.example", subject: "Receipt for your purchase — order #48213", receivedAt: daysAgo(10), isFromNoReply: true, labelIds: ["CATEGORY_UPDATES"] });
  const d = decide(m, "reference", ctx({ senderCount: 5 }));
  assert.equal(d.confidence, "high");
  assert.equal(d.destination, "reference");
  const asNoise = decide(m, "safe_noise", ctx({ senderCount: 5 }));
  assert.equal(asNoise.confidence, "protected");
  assert.equal(asNoise.destination, "reference"); // record is never noise
});

test("3. lifecycle: shipping/status mail is HELD while current, becomes safe noise once stale", () => {
  const fresh = meta({ id: "s1", fromEmail: "notify@courier.example", subject: "Your package is out for delivery", receivedAt: daysAgo(2), isFromNoReply: true, labelIds: ["CATEGORY_UPDATES"] });
  const held = decide(fresh, "safe_noise", ctx({ senderCount: 6 }));
  assert.equal(held.confidence, "protected");
  assert.match(held.protectedFamily ?? "", /^status_/); // kept while useful
  const stale = meta({ ...fresh, id: "s2", threadId: "t-s2", receivedAt: daysAgo(45), hasListUnsubscribe: true });
  const gone = decide(stale, "safe_noise", ctx({ senderCount: 6 }));
  assert.equal(gone.confidence, "high");
  assert.ok(gone.signals.some((s) => s.name === "status_stale"));
});

test("4. protected/actionable mail never enters Tidy: finance sector, security codes, action-required wording, my own conversations", () => {
  const bank = meta({ id: "p1", fromEmail: "info@santander.ie", subject: "Your credit card statement is ready", receivedAt: daysAgo(20), hasListUnsubscribe: true, labelIds: ["CATEGORY_PROMOTIONS"] });
  assert.equal(decide(bank, "safe_noise", ctx({ senderCount: 20 })).confidence, "protected");
  const otp = meta({ id: "p2", fromEmail: "noreply@service.example", subject: "Your verification code is inside", receivedAt: daysAgo(30), isFromNoReply: true });
  assert.equal(decide(otp, "safe_noise", ctx()).confidence, "protected");
  const due = meta({ id: "p3", fromEmail: "billing@utility.example", subject: "Action required: payment failed for invoice 22", receivedAt: daysAgo(9) });
  const dd = decide(due, "safe_noise", ctx({ senderCount: 8 }));
  assert.equal(dd.confidence, "actionable");
  assert.equal(dd.destination, "today_review"); // needs the user, never auto-filed
  const mine = meta({ id: "p4", threadId: "t-mine", fromEmail: "amy@outlook.com", fromName: "Amy Byrne", subject: "Re: Weekend", receivedAt: daysAgo(8) });
  assert.equal(decide(mine, "safe_noise", ctx({ myThreads: new Set(["t-mine"]) })).confidence, "protected");
});

test("5. ambiguous mail: unknown identity/purpose → UNCERTAIN → Review, never auto-handled", () => {
  const m = meta({ id: "a1", fromEmail: "info@obscureventure.example", subject: "Quarterly synergies brief", receivedAt: daysAgo(15) });
  const d = decide(m, "safe_noise", ctx({ senderCount: 1 }));
  assert.equal(d.confidence, "uncertain");
  assert.equal(d.destination, "review_uncertain");
});

test("user-confirmed rules override heuristics in BOTH directions and stay narrow", () => {
  const m = meta({ id: "u1", fromEmail: "news@fashionstore.example", subject: "FLASH SALE — 40% off", receivedAt: daysAgo(12), hasListUnsubscribe: true, labelIds: ["CATEGORY_PROMOTIONS"] });
  const view = describeMsg(m, { myThreads: new Set(), sentToDomains: new Set(), senderCount: 14 });
  const keep = mapPolicy(m, view, "safe_noise", { senderCount: 14 }, { ruleId: "rul-1", target: { kind: "sender", value: "news@fashionstore.example" }, verdict: "never_auto_handle", reason: "keep these", origin: "user_confirmation", source: "review_learn_confirmed", createdAt: daysAgo(1) });
  assert.equal(keep.confidence, "protected"); // "never handle this sender" beats a perfect noise score
  const pin = mapPolicy(m, view, "safe_noise", { senderCount: 14 }, { ruleId: "rul-2", target: { kind: "sender", value: "news@fashionstore.example" }, verdict: "reference", reason: "keep as records", origin: "user_confirmation", source: "review_learn_confirmed", createdAt: daysAgo(1) });
  assert.equal(pin.confidence, "protected"); // pinned to the OTHER lane — this lane may not touch it
});
