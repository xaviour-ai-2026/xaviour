/**
 * Payment evidence (2026-11-12): a subject that asks for a deposit, explains how to pay it or says it is still on its
 * way is not a deposit paid. Only wording that says the money arrived (received, paid, successful, confirmed, completed,
 * a receipt) is told as "A deposit was paid". A request is never quiet and never closed: it is a payment requested
 * (payment_requested, worth knowing) and a payment still processing is "not understood yet", never routine.
 * 2026-11-13: a bare "Payment for deposit #…" proves no payment (the owner's three stored mails of that shape read
 * payment_status unknown): it is a payment notice whose status is not confirmed (payment_notice). And "due soon" is
 * said only with timing evidence: a deposit asked for is "requested"; its day appears only from a stored deadline.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildScenarios, SCENARIO_SESSION } from "../src/api/scenarios.ts";
import { explainAttention } from "../src/attention.ts";
import { projectSituation, recommendationOf } from "../src/clientProjection.ts";
import { classifyAutomated, demandOf, noticeFamiliesOf } from "../src/consequence.ts";
import { combineEvidence, readBodyDeterministic } from "../src/evidence.ts";
import { processPending } from "../src/orchestrator.ts";
import { prepare } from "../src/shadow/intake.ts";
import { createSystem, sync, type Sys } from "../src/system.ts";
import { HOUR } from "../src/util.ts";
import { ACC, SELF, SESSION } from "./fixture.ts";

const C = "AUTOMATED_CONSEQUENTIAL", L = "AUTOMATED_LOW_VALUE", U = "AUTOMATED_UNCERTAIN";
const PAID = ["deposit_paid"];
const fam = (s: string, opts: { promo?: boolean; bulk?: boolean } = {}) => { const v = classifyAutomated(s, opts); return [v.cls, ...v.families]; };
const says = (s: string) => classifyAutomated(s);

test("P1 a deposit REQUESTED (instructions, how to pay, due, reminder) is a payment requested, never a deposit paid", () => {
  for (const s of ["Deposit payment instructions for booking 99", "Instructions for your deposit payment", "How to pay your deposit", "Reminder: your deposit is due", "Please pay your deposit to secure booking 99",
    "Deposit payment reminder for booking 99", "Your deposit payment link for booking 99", "Deposit payment request from Harbour Stay", "Payment details for your deposit", "Complete your deposit payment"]) {
    const v = says(s);
    assert.ok(!v.families.includes("deposit_paid"), `${s}: told as paid (${v.families.join(",")})`);
    assert.deepEqual([v.cls, ...v.families], [C, "payment_requested"], s);   // 2026-11-13: was payment_due ("A bill is due soon": a time no subject here states)
    assert.equal(demandOf(noticeFamiliesOf(s, v.families)), "know", s);          // worth knowing: never quiet, never closed
    assert.deepEqual([v.signals, v.resolves], [[], []], s);                       // and it settles nothing
  }
  // Even filed by the pre-filter as bulk mail, a request stays visible.
  assert.deepEqual(fam("Deposit payment instructions for booking 99", { promo: true, bulk: true }), [C, "payment_requested"]);
  // Existing families are untouched.
  assert.deepEqual(noticeFamiliesOf("Payment due in 5 days", says("Payment due in 5 days").families), ["payment_due"]);
  assert.deepEqual(says("Deposit payment due").families, ["account_past_due", "payment_partial"]);   // as before: money owed, "act"
  assert.deepEqual(says("We have not received your deposit").families, ["payment_requested"]);        // was told as paid
});

test("P2 an invoice issued is not a payment; a payment still processing is not a payment received", () => {
  for (const s of ["Invoice 1042 issued", "Your invoice is ready"]) assert.deepEqual(fam(s), [L], s);                       // as before: no paid family, settles nothing
  for (const s of ["Your payment is processing", "Your deposit payment is processing", "Deposit payment initiated", "Deposit payment pending", "We are processing your deposit payment", "Your deposit payment has been scheduled"]) {
    const v = says(s);
    assert.deepEqual([v.cls, v.families, v.signals, v.resolves], [U, [], [], []], s);                                      // not understood: asked about, never quiet
  }
  // Processing is never made routine by a routine word beside it, nor by the bulk category.
  assert.deepEqual(fam("Deposit payment processing: receipt to follow"), [U]);
  assert.deepEqual(fam("Your deposit payment is processing", { bulk: true }), [U]);
});

test("P3 a deposit RECEIVED (received, paid, successful, confirmed, completed, a receipt) is told as a deposit paid", () => {
  for (const s of ["Deposit received — thank you", "We received your deposit", "Your deposit has been paid", "Deposit payment successful", "Receipt for your deposit payment",
    "Deposit payment received for your booking", "Deposit received for your booking", "Thank you, your deposit payment was received", "Your deposit payment is confirmed",
    "Deposit payment completed", "Thank you for your payment: deposit #1000042", "Payment received for deposit #1000042 on booking #k00abc1"]) {
    assert.deepEqual(fam(s), [C, ...PAID], s);
    assert.equal(demandOf(PAID), "know");
  }
  // Failure or remainder wording still wins over the receipt (unchanged).
  assert.ok(says("Action Required: Payment failed for deposit #1000033 on booking #y00xyz2").families.includes("payment_partial"));
  assert.ok(says("Deposit received; remaining balance due on arrival").families.includes("payment_partial"));
});

/** One more automated mail in the scenario mailbox (as decisionScenarios.test.ts's addMail). */
function addMail(sys: Sys, key: string, from: string, subject: string, hoursAgo: number): void {
  sys.provider.put({ objectId: `scen-${key}`, source: "gmail", accountId: "acc-gmail", containerId: `t-${key}`, kind: "message", author: from, participants: [from, "sam@syncorp.example"],
    title: subject, body: `Automated message. ZXPAY-${key}.`, occurredAt: new Date(sys.clock.nowMs() - hoursAgo * HOUR).toISOString() });
  const e = sys.provider.toEvent(`scen-${key}`);
  prepare(sys, e, "notification");
  sys.log.ingest(e);
  processPending(sys);
}
const cardOf = (sys: Sys, key: string) => { const sid = sys.correlator.situationOf(sys.log.byObject(`scen-${key}`)!.id)!; return { sid, card: projectSituation(sys, SCENARIO_SESSION, sid)!, seen: explainAttention(sys, sys.store.get(sid)) }; };

test("P4 a merchant's unrelated receipt does not turn its deposit instructions into a deposit paid", () => {
  const sys = buildScenarios(), FROM = "no-reply@harbourstay.example";
  addMail(sys, "instr", FROM, "Deposit payment instructions for booking 99", 3);
  const alone = cardOf(sys, "instr");
  addMail(sys, "receipt", FROM, "Receipt for your order 5531", 1);
  const instr = cardOf(sys, "instr"), receipt = cardOf(sys, "receipt");
  for (const x of [alone, instr]) {
    assert.doesNotMatch(`${x.card.reason} ${x.card.title}`.replace("Deposit payment instructions for booking 99", ""), /\bpaid\b|\breceived\b/i, x.card.reason);
    assert.deepEqual([x.card.reasonCode, x.card.candidateSection], ["NOTICE_KNOW", "WORTH_KNOWING"], x.card.reason);
    assert.notEqual(x.seen.level, "none_needed");
    assert.ok(!["HANDLED", "QUIET"].includes(x.card.candidateSection));
  }
  assert.equal(instr.card.reason, alone.card.reason, "the receipt changed what the instructions card says");
  assert.notEqual(instr.sid, receipt.sid, "the unrelated receipt joined the deposit's situation");
});

test("P5 a body that asks for the deposit never reads as payment received", () => {
  const r = (body: string) => readBodyDeterministic(body, { occurredAt: "2026-11-12T09:00:00.000Z" });
  for (const body of ["Please pay your deposit of EUR 200 by bank transfer using the details below.", "To confirm booking 99, a deposit payment of EUR 200 is required. Payment instructions follow.",
    "Your deposit payment is being processed. We will email you once the payment has been received."]) {
    const x = r(body);
    assert.notEqual(x.payment_status, "received", body);
    assert.ok(!x.signals.includes("pay_received") || x.payment_status === "unknown", body);
  }
  assert.equal(r("Please pay your deposit of EUR 200 by bank transfer using the details below.").payment_status, "unknown");
});

// ── 2026-11-13: status not confirmed, and no time claimed without timing evidence ──────────────────────────────────
const NOTICE = "Payment for deposit #1000042 on booking #k00abc1", RENT = "no-reply@rentco.example";
type Mail = { from?: string; subject: string; at?: string; body?: string; deadline?: string | null; paid?: string | null };
/** Invented mail with an optional read body (booking.test.ts's start()): both readers' answers, as the evidence pass stores them. */
function start(mail: Mail[], now = "2026-10-01T09:00:00.000Z") {
  const sys = createSystem({ now, session: SESSION, selfIdentity: SELF, accounts: [{ accountId: ACC.gmail, source: "gmail" }] });
  sys.graph.add("Sam Rivera", "person", [SELF], "self", "seed");
  const ids = mail.map((m, n) => {
    const objectId = `pay-${n}`, from = m.from ?? RENT, at = m.at ?? "2026-10-01T08:00:00.000Z";
    sys.provider.put({ objectId, source: "gmail", accountId: ACC.gmail, containerId: `th-${objectId}`, kind: "message", author: from, participants: [from, SELF], title: m.subject, body: m.body ?? "Automated message.", occurredAt: at });
    const e = sys.provider.toEvent(objectId);
    prepare(sys, e, "notification");
    const r = sys.log.ingest(e);
    assert.equal(r.status, "accepted");
    if (r.status === "accepted" && m.body) sys.evidence.set(r.event.id, combineEvidence(sys, r.event, readBodyDeterministic(m.body, { occurredAt: at }), { next_move: null, payment_status: m.paid ?? null, action_required: null, initiated_by_user: null, deadline: m.deadline ?? null, authored_by_reader: null }, { readAt: at, attempt: 1 }));
    sync(sys); processPending(sys);
    return objectId;
  });
  const cardAt = (o: string) => { const sid = sys.correlator.situationOf(sys.log.byObject(o)!.id)!; return { sid, card: projectSituation(sys, SESSION, sid)!, seen: explainAttention(sys, sys.store.get(sid)) }; };
  return { sys, ids, cardAt };
}
const told = (c: { reason: string; recommendation: { move: string } }) => `${c.reason} ${c.recommendation.move}`;

test("P6 'Payment for deposit #…' proves no payment: a payment notice, status not confirmed, never paid, never quiet, never 'act'", () => {
  for (const s of [NOTICE, "Payment for deposit #1000042", "Deposit payment for booking #k00abc1", "Your deposit payment"]) {
    const v = says(s);
    assert.deepEqual([v.cls, ...v.families], [C, "payment_notice"], s);
    assert.equal(demandOf(noticeFamiliesOf(s, v.families)), "know", s);
    assert.deepEqual([v.signals, v.resolves], [[], []], s);
  }
  assert.deepEqual(fam(NOTICE, { promo: true, bulk: true }), [C, "payment_notice"]);            // bulk mail or not, it stays visible
  const { cardAt, ids } = start([{ subject: NOTICE }]);
  const { card, seen } = cardAt(ids[0]!);
  assert.deepEqual([card.reasonCode, card.candidateSection, card.attentionLevel], ["NOTICE_KNOW", "WORTH_KNOWING", "MUST_KNOW"]);
  assert.equal(card.reason, "A deposit payment notice, not confirmed as paid. Worth knowing; nothing to decide.");
  assert.doesNotMatch(told(card), /was paid|due soon|\bPay on\b/i);
  assert.notEqual(seen.level, "none_needed");
  assert.equal(card.primaryAction?.label, "Got it");                                            // the user's word files it; nothing closes it for them
});

test("P7 instructions are not a receipt, and pending is not completed", () => {
  assert.deepEqual(fam("Deposit payment instructions for booking 99"), [C, "payment_requested"]);
  assert.deepEqual(fam("Deposit payment received for booking 99"), [C, "deposit_paid"]);
  assert.deepEqual(fam("Deposit payment pending for booking 99"), [U]);
  assert.deepEqual(fam("Deposit payment completed for booking 99"), [C, "deposit_paid"]);
  assert.deepEqual(fam("Complete your deposit payment for booking 99"), [C, "payment_requested"]);   // "complete" asks; "completed" tells
  assert.deepEqual(fam("Deposit not yet paid for booking 99"), [C, "payment_requested"]);
});

test("P8 a merchant's unrelated receipt does not make its separate deposit notice read as paid; a confirmed receipt stays paid", () => {
  const alone = start([{ subject: NOTICE }]);
  const both = start([{ subject: NOTICE }, { subject: "Receipt for your order 5531", at: "2026-10-01T08:30:00.000Z", body: "Thank you for your payment. Your payment was received.", paid: "received" },
    { subject: "Payment received for deposit #9000001 on booking #zz91abc", at: "2026-10-01T08:40:00.000Z" }]);
  const a = alone.cardAt(alone.ids[0]!), n = both.cardAt(both.ids[0]!), other = both.cardAt(both.ids[2]!);
  assert.equal(n.card.reason, a.card.reason, "another mail changed what the deposit notice says");
  assert.doesNotMatch(n.card.reason, /was paid/);
  assert.notEqual(n.sid, both.cardAt(both.ids[1]!).sid, "the unrelated receipt joined the deposit notice");
  assert.equal(other.card.reason, "A deposit was paid. Worth knowing; nothing to decide.");     // an actual receipt, by its own words
});

test("P9 no 'due soon' and no day without timing evidence; with a stored deadline the day is said", () => {
  const ASK = "Deposit payment instructions for booking 99";
  const bare = start([{ subject: ASK }]), c = bare.cardAt(bare.ids[0]!).card;
  assert.equal(c.reason, "A deposit payment is requested. Worth knowing; nothing to decide.");
  assert.equal(c.dueAt, null);
  assert.doesNotMatch(told(c), /due soon|\bbefore\b|\bby \d/i, told(c));
  assert.deepEqual([c.reasonCode, c.candidateSection, c.engagement], ["NOTICE_KNOW", "WORTH_KNOWING", "obligation"]);
  assert.match(c.recommendation.move, /^Pay on rentco\.example's own site, if it is still owed\.$/);
  // Both readers agree on the day the body states: the card carries it and says it.
  const dated = start([{ subject: ASK, body: "A deposit of EUR 200 secures booking 99. Payment is due by 20 October 2026.", deadline: "2026-10-20" }]), d = dated.cardAt(dated.ids[0]!).card;
  assert.equal(d.dueAt, "2026-10-20");
  assert.match(d.recommendation.move, /^Pay on rentco\.example's own site before 20 Oct, if it is still owed\.$/);
  // A bill whose own subject states the timing keeps its wording (unchanged).
  const bill = start([{ from: "billing@brightwater-energy.example", subject: "Your Brightwater bill is due in 5 days" }]), b = bill.cardAt(bill.ids[0]!).card;
  assert.equal(b.reason, "A bill is due soon. Worth knowing; nothing to decide.");
  assert.match(b.recommendation.move, /before 6 Oct, unless it is paid automatically\.$/);
});

test("P10 only body evidence both readers confirmed, on that same mail, lets a payment notice say paid", () => {
  const BODY = "Thank you for your payment. Your payment has been received.";
  const reason = (m: Mail[]) => { const x = start(m); return x.cardAt(x.ids[0]!).card.reason; };
  assert.equal(reason([{ subject: NOTICE, body: BODY, paid: "received" }]), "A deposit was paid. Worth knowing; nothing to decide.");
  const UNSURE = "A deposit payment notice, not confirmed as paid. Worth knowing; nothing to decide.";
  assert.equal(reason([{ subject: NOTICE, body: BODY }]), UNSURE, "one reader alone is a candidate, not confirmed");
  assert.equal(reason([{ subject: NOTICE, body: BODY, paid: "pending" }]), UNSURE, "the readers disagree");
  assert.equal(reason([{ subject: NOTICE, body: "We will take the payment for your deposit on collection.", paid: "pending" }]), UNSURE);
});

test("P11 the next step follows the payment evidence: unknown → open the message; pending → pending, not completed; paid → nothing asked; requested → their own site", () => {
  const move = (m: Mail[]) => { const x = start(m); return x.cardAt(x.ids[0]!).card; };
  // Status unknown: nothing proves it is settled, owed or paid, so the next step is to look. Never "nothing to do".
  const unknown = move([{ subject: NOTICE }]);
  assert.equal(unknown.recommendation.move, "Open the message to check whether anything is still owed.");
  assert.doesNotMatch(unknown.recommendation.move, /nothing to do|\bdue\b|\bpaid\b|\bPay on\b/i);
  assert.equal(unknown.primaryAction?.label, "Got it");                                         // the card's own actions, unchanged
  // Processing: said as pending, not completed; never paid, never due, still visible and unjudged.
  for (const s of ["Your deposit payment is processing", "Deposit payment pending for booking 99"]) {
    const pending = move([{ subject: s }]);
    assert.equal(pending.reasonCode, "NOT_UNDERSTOOD", s);
    assert.equal(pending.recommendation.move, "The subject says a payment is pending, not completed. Open the message to check its status.", s);
    assert.doesNotMatch(told(pending), /\bpaid\b|\bdue\b|nothing to do/i, s);
    assert.ok(!["HANDLED", "QUIET"].includes(pending.candidateSection), s);
  }
  // A message Xaviour could not read that is not about a pending payment keeps its wording (unchanged).
  assert.equal(recommendationOf({ ...unknown, reasonCode: "NOT_UNDERSTOOD" }, "2026-10-01").move, "Xaviour could not read this message, so it will not judge it. Read it yourself.");
  // Controls: a confirmed receipt stays informational (by its subject, or by body evidence both readers confirmed).
  assert.equal(move([{ subject: "Deposit received — thank you" }]).recommendation.move, "Nothing to do; worth knowing.");
  assert.equal(move([{ subject: NOTICE, body: "Thank you for your payment. Your payment has been received.", paid: "received" }]).recommendation.move, "Nothing to do; worth knowing.");
  // And an explicit request still says where to pay, with no day invented.
  assert.equal(move([{ subject: "Deposit payment instructions for booking 99" }]).recommendation.move, "Pay on rentco.example's own site, if it is still owed.");
});
