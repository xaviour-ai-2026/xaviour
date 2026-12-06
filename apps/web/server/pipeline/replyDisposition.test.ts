/**
 * Reply-disposition tests — the four outcomes on the spec's examples plus the
 * traps found on the five real threads (courtesy asks, closed round-trips,
 * pending deliveries, canned non-answers). Pure; no Gmail, no model.
 * Run: pnpm test:dispo
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { NormalizedMessage } from "../types";
import { replyDisposition } from "./replyDisposition";

let n = 0;
const them = { name: "Clare Smith", email: "clare@clinic.example" };
const me = { name: "Alexander Hartley", email: "me@example.com" };
const msg = (body: string, p: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
  id: `m${++n}`, threadId: "T", from: p.isSentByMe ? me : them, to: [p.isSentByMe ? them.email : me.email], subject: "Re: appointment", snippet: "", bodyText: body,
  receivedAt: `2026-08-1${Math.min(9, n)}T10:00:00Z`, labelIds: [], hasListUnsubscribe: false, isFromNoReply: false, isSentByMe: false, ...p,
});
const run = (latest: NormalizedMessage, thread: NormalizedMessage[] = [latest], extra = {}) => replyDisposition({ latest, thread, ...extra });

test("direct question / scheduling choice → reply_needed", () => {
  assert.equal(run(msg("We have another chiropractor on Friday if that works for you? Alternatively the following week. Let me know what works best.")).disposition, "reply_needed");
  assert.equal(run(msg("Could you confirm the invoice total?")).disposition, "reply_needed");
});

test("counterpart owns the next action → waiting; timing captured when named, flagged when absent", () => {
  const a = run(msg("Thank you for raising this ticket. I have made our contractor aware of this, and they will be in contact to arrange access."));
  assert.equal(a.disposition, "waiting"); assert.equal(a.commitment?.timingEvidence, false);
  const b = run(msg("The order has now been processed and it should arrive within 1–2 weeks. You'll receive tracking once it ships. Please let me know if you need anything else."));
  assert.equal(b.disposition, "waiting"); assert.equal(b.commitment?.windowLabel, "within 1–2 weeks"); assert.ok(b.commitment?.dueAt);
});

test("acknowledgement / completed round-trip with nothing outstanding → no_reply_needed", () => {
  const mine = msg("I'd like to reschedule for Monday at 4.20 please.", { isSentByMe: true });
  const theirs = msg("Hi Alex, That's perfect, I'll reschedule that for you. Kind regards, Reception");
  assert.equal(run(theirs, [mine, theirs]).disposition, "no_reply_needed");
  assert.equal(run(msg("Thanks so much, all sorted now. Have a great weekend!")).disposition, "no_reply_needed");
});

test("I already replied after it → no_reply_needed; my message is latest → waiting", () => {
  assert.equal(run(msg("Can you do Friday?"), undefined, { repliedAfter: true }).disposition, "no_reply_needed");
  assert.equal(run(msg("Yes, Friday works.", { isSentByMe: true })).disposition, "waiting");
});

test("canned non-answer to my open escalation → reply_needed (unresolved)", () => {
  const mine = msg("Please escalate this to a human agent and review my usage.", { isSentByMe: true });
  const bot = msg("While our Support team is unable to manually reset or work around usage limits, you can learn about best practices here. If you've hit a limit you'll need to wait, or consider purchasing an upgraded plan.");
  assert.equal(run(bot, [mine, bot]).disposition, "reply_needed");
});

test("courtesy asks are not asks: 'rate the support' / 'let me know if you need anything' alone never force a reply", () => {
  const r = run(msg("Your refund has been processed. If you have a moment, I'd appreciate if you could rate the support you received. Please let me know if you need anything else."));
  assert.notEqual(r.disposition, "reply_needed");
});

test("historical behaviour only supports, never decides", () => {
  const ask = msg("Which day suits you?");
  assert.equal(run(ask, [ask], { history: { inbound: 10, answered: 0 } }).disposition, "reply_needed", "a real question wins even if I never reply to this sender");
  const fyi = msg("Just letting you know the office is closed Monday.");
  assert.notEqual(run(fyi, [fyi], { history: { inbound: 10, answered: 10 } }).disposition, "reply_needed", "a high reply rate cannot invent a question");
});

test("thin evidence → uncertain, never a proactive draft", () => {
  assert.equal(run(msg("Hi Alexander, see attached.")).disposition, "uncertain");
});

// ── Waiting from a `waiting` disposition: explicit window vs soft review ──
test("commitmentWaiting: explicit window → real due date; no timeframe → soft 7-day review, never overdue, honest copy", async () => {
  const { commitmentWaiting } = await import("./store");
  const base = { state: "pending" as const, urgency: "", kicker: "", headline: "Re: 12 Harbour Row", narrative: "", workSteps: [], recommendedAction: { title: "", buttonLabel: "", outcome: "" }, alternatives: [], nextUp: "", confidence: 80, reasons: [], evidenceExcerpt: "", person: { personId: "p", name: "Steven Larkin", role: "Contact", initials: "SL" } };
  const at = "2026-08-14T09:15:00Z";
  const untimed = { ...base, decisionId: "d-1", sourceRef: { providerMessageId: "m1", providerConversationId: "T1", sender: "s@x.ie", receivedAt: at }, replyDisposition: { disposition: "waiting" as const, why: [], commitment: { what: "have made our contractor aware", timingEvidence: false } } };
  const timed = { ...base, decisionId: "d-2", sourceRef: { providerMessageId: "m2", providerConversationId: "T2", sender: "j@o.com", receivedAt: at }, replyDisposition: { disposition: "waiting" as const, why: [], commitment: { what: "should arrive", windowLabel: "within 1–2 weeks", dueAt: "2026-08-28T09:15:00Z", timingEvidence: true } } };
  const day = 864e5; const t0 = Date.parse(at);
  // 3 days later: untimed is calm, not due, says "No timeframe given — watching"
  const [u3] = commitmentWaiting([untimed], [], t0 + 3 * day);
  assert.equal(u3!.aging, "calm"); assert.equal(u3!.softReview?.due, false); assert.match(u3!.narrative, /^No timeframe given — watching for an update/);
  // 8 days later: still NOT overdue, but the soft review is due → "No update for 7 days"
  const [u8] = commitmentWaiting([untimed], [], t0 + 8 * day);
  assert.equal(u8!.aging, "calm"); assert.equal(u8!.softReview?.due, true); assert.match(u8!.narrative, /^No update for 7 days/);
  // explicit window: no softReview; overdue only after the named window passes
  const [t3] = commitmentWaiting([timed], [], t0 + 3 * day);
  assert.equal(t3!.softReview, undefined); assert.equal(t3!.aging, "calm"); assert.equal(t3!.nextStep.at, "2026-08-28T09:15:00Z");
  const [t20] = commitmentWaiting([timed], [], t0 + 20 * day);
  assert.equal(t20!.aging, "overdue");
});
