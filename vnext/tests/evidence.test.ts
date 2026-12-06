/**
 * Phase 3A-C body evidence: the deterministic reader, how two readings combine into claims, and Xaviour's rules over
 * them. Synthetic bodies only (invented vendors, numbers and wording). What must hold whatever the readers say: a
 * claim may raise attention; the only lowering is a declined payment that a CONFIRMED receipt for the SAME reference
 * settled (needs_you → must_know); nothing lowers an ask, a not-understood message, a security or account-control
 * notice; nothing becomes watching or quiet from a body; and nothing readable from a body is stored.
 * Findings of the 3A-C review (round 1) are pinned in E8.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { explainAttention } from "../src/attention.ts";
import { decide } from "../src/decisionApi.ts";
import { combineEvidence, readBodyDeterministic, readMarkerOf, relateBodies, validEvidence, type ModelEvidence } from "../src/evidence.ts";
import { wake } from "../src/orchestrator.ts";
import { canvas } from "../src/projection.ts";
import type { ExtractOutput } from "../src/stubModel.ts";
import type { Sys } from "../src/system.ts";
import { arrive, build, MARTA, OBJECTS, SELF, SESSION } from "./fixture.ts";

const T = (h: number, m = 0) => `2026-10-01T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00.000Z`;
const CTX = { occurredAt: T(8) };
const NONE: ModelEvidence = { next_move: null, payment_status: null, action_required: null, initiated_by_user: null, deadline: null, authored_by_reader: null };
const READ = { readAt: "test-read", attempt: 1 };
let n = 0;
const bot = (sys: Sys, address: string) => { sys.graph.add(address, "org", [address], "automated", "deterministic"); return address; };
/** Bodies read in this test, by object id: what an evidence pass would hold in memory while relating them. */
const bodies = new Map<string, string>();
/** One machine mail; its body is read by the deterministic reader and `model` stands for the model's reading. */
function notice(sys: Sys, from: string, subject: string, at: string, body: string | null, model: Partial<ModelEvidence> | null = {}, thread?: string) {
  const id = `ev${++n}`;
  arrive(sys, [{ ...OBJECTS.m1!, objectId: id, containerId: thread ?? `th-${id}`, author: from, participants: [from, SELF], title: subject, body: body ?? "x", occurredAt: at }]);
  const e = sys.log.byObject(id)!;
  if (body !== null) { bodies.set(id, body); sys.evidence.set(e.id, combineEvidence(sys, e, readBodyDeterministic(body, { occurredAt: at }), model === null ? null : { ...NONE, ...model }, READ)); }
  return id;
}
/** The evidence pass relates the bodies it read together (in memory), then keeps only the relations. */
function relate(sys: Sys, ids: string[]) {
  const reads = ids.map((id) => { const e = sys.log.byObject(id)!; return { eventId: e.id, subject: readMarkerOf(sys, e.id)!.subject, refs: readBodyDeterministic(bodies.get(id)!, { occurredAt: e.occurredAt }).refs }; });
  for (const [eventId, rel] of relateBodies(reads)) readMarkerOf(sys, eventId)!.relations = rel;
}
const level = (sys: Sys, objectId: string) => explainAttention(sys, sys.store.get(sys.correlator.situationOf(sys.log.byObject(objectId)!.id)!));

const SUPPORT = "no-reply-support@cloud.example";
const BILL = "billing-noreply@mail.acme.example";
const WORKING = "Hello, thank you for contacting us. Our service team is currently reviewing your request and we will get back to you within 24 hours.";
const ASKING = "Hello, to continue we need more information from you. Please reply with the region and account details.";

test("E1 deterministic reader: codes and an anchored date; references and amounts only in memory", () => {
  const r = (body: string) => readBodyDeterministic(body, CTX);
  assert.equal(r(WORKING).next_move, "other");
  assert.equal(r(ASKING).next_move, "user");
  assert.equal(r(`${WORKING} ${ASKING}`).next_move, "unknown", "both readings in one body: ambiguous, never confirmed");
  assert.equal(r("Your case has been resolved. Thank you.").next_move, "none");
  assert.equal(r("Your payment was declined. Please update your card.").payment_status, "failed");
  assert.equal(r("We've received your payment of €12.40. Thank you for your payment.").payment_status, "received");
  assert.equal(r("We received your payment. An earlier payment was declined.").payment_status, "unknown");
  assert.equal(r("Your payment of EUR 49.00 for invoice INV-1 was declined.").payment_status, "failed", "a short gap within the sentence");
  assert.equal(r("Your payment. The order was declined by the shop.").payment_status, null, "never across a sentence");
  assert.equal(r("We received your partial payment for invoice INV-2026-0042. A balance is still due.").payment_status, "unknown", "a part payment settles nothing");
  assert.equal(r("New sign-in detected. If this wasn't you, please reset your password.").action_required, "conditional");
  assert.equal(r("Action required: update your billing details.").action_required, "yes");
  assert.equal(r("Action required: confirm your details by 10 October 2026 or your account will be closed. If you did not request this, contact us.").action_required, "unknown", "a footer does not silence a demand");
  assert.equal(r("No action is required.").action_required, "no");
  assert.equal(r("You recently changed your recovery email.").initiated_by_user, "claimed");
  assert.equal(r("These versions are deprecated and will be retired on October 31, 2026. Upgrade before 2026-10-20.").deadline, "2026-10-20");
  assert.equal(r("Invoice issued 30 September 2026. © 2026 Example Ltd, 5 November 2026 edition").deadline, null);
  assert.equal(r("Retirement scheduled for 1 March 2026.").deadline, null, "already past");
  assert.equal(r("Retirement scheduled for 1 March.").deadline, null, "no year: not stated in full");
  // References and amounts are normalised in memory so two bodies can be related; they are not part of any claim.
  const a = r("Invoice number INV-2026-0042 for EUR 1,234.50 could not be processed.");
  const b = r("Thank you for your payment of €1.234,50 for invoice INV-2026-0042.");
  assert.deepEqual([a.refs.references, a.refs.amounts], [b.refs.references, b.refs.amounts]);
});

test("E2 claims: CONFIRMED needs agreement and a confirmable predicate; nothing readable is stored", () => {
  const sys = build(); bot(sys, SUPPORT);
  const id = notice(sys, SUPPORT, "[Case 100000000000001] New correspondence added", T(8), `${WORKING} Invoice INV-2026-0042, EUR 1,284.37.`, { next_move: "other" });
  const claims = sys.evidence.get(sys.log.byObject(id)!.id)!;
  const move = claims.find((c) => c.predicate === "next_move")!;
  assert.deepEqual([move.value, move.basis, move.claimStatus], ["other", "both", "CONFIRMED"]);
  assert.match(move.subject, /^cloud\.example\|ref:[0-9a-f]{16}$/, "the case number is not repeated in the evidence");
  assert.deepEqual(readMarkerOf(sys, sys.log.byObject(id)!.id)!.signals, ["next_other"]);
  assert.ok(claims.every(validEvidence));
  // Review round 1, H1: no reference or amount, and no hash of one, is stored: not even reversibly.
  assert.doesNotMatch(JSON.stringify(claims), /INV|2026-0042|1284|1,284|EUR|"refs"/);
  assert.equal(validEvidence({ ...claims[0]!, refs: { amount: ["0123456789abcdef"] } }), false, "the first version's hashed rows are not evidence");
  assert.equal(validEvidence({ ...claims[0]!, signals: ["free text"] }), false);
  assert.equal(validEvidence({ ...claims[0]!, relations: [{ kind: "same_reference", eventId: "INV-2026-0042" }] }), false);
  const disagree = notice(sys, SUPPORT, "[Case 100000000000002] New correspondence added", T(8), WORKING, { next_move: "user" });
  assert.deepEqual(((x) => [x.value, x.claimStatus])(sys.evidence.get(sys.log.byObject(disagree)!.id)!.find((c) => c.predicate === "next_move")!), ["unknown", "CANDIDATE"]);
  const modelOnly = notice(sys, SUPPORT, "[Case 100000000000003] New correspondence added", T(8), "Hello.", { next_move: "other" });
  assert.equal(sys.evidence.get(sys.log.byObject(modelOnly)!.id)!.find((c) => c.predicate === "next_move")!.claimStatus, "CANDIDATE");
  const claimed = notice(sys, "no-reply@accounts.cloud.example", "Two-factor authentication was disabled", T(8), "You recently disabled two-step verification.", { initiated_by_user: "claimed" });
  assert.equal(sys.evidence.get(sys.log.byObject(claimed)!.id)!.find((c) => c.predicate === "initiated_by_user")!.claimStatus, "CANDIDATE", "who did something is never confirmed");
});

test("E3 support case: a body never makes it watching; a body that says 'your move' raises it", () => {
  const sys = build(); bot(sys, SUPPORT);
  notice(sys, SUPPORT, "Cloud Support: You have opened a new Support case: 100000000000001", T(6), "You have opened a new case. We will get back to you.", { next_move: "other" });
  const last = notice(sys, SUPPORT, "[Case 100000000000001] New correspondence added", T(8), WORKING, { next_move: "other" });
  assert.deepEqual(level(sys, last), { level: "watching", reason: "WAITING_ON_VENDOR" }, "Phase 3G: the vendor's own word, both readers: theirs to move");
  assert.equal(canvas(sys, SESSION).status, "CLEAR");
  const s2 = build(); bot(s2, SUPPORT);
  const a = notice(s2, SUPPORT, "[Case 100000000000005] New correspondence added", T(8), ASKING, { next_move: "unknown" });
  assert.deepEqual(level(s2, a), { level: "needs_you", reason: "EVIDENCE_ACTION" });
  const s3 = build(); bot(s3, SUPPORT);
  const b = notice(s3, SUPPORT, "[Case 100000000000006] New correspondence added", T(8), "Hello.", { next_move: "user" });
  assert.deepEqual(level(s3, b), { level: "needs_you", reason: "EVIDENCE_ACTION" });
});

const DECLINED = "Your payment of EUR 49.00 for invoice INV-2026-0042 was declined.";
const RECEIVED = "We've received your payment of EUR 49.00 for invoice INV-2026-0042. Thank you for your payment.";
/** A decline then a later mail, read together in one pass (as the runner does for payment Situations). */
function pair(first: string | null, later: string | null, model: Partial<ModelEvidence> = { payment_status: "received" }, laterAt = T(9), laterFrom = BILL, laterSubject = "Acme Workspace: We've received your payment for example.org") {
  const sys = build(); bot(sys, BILL); if (laterFrom !== BILL) bot(sys, laterFrom);
  const d = notice(sys, BILL, "Acme Workspace: Payment was declined for example.org", T(8), first, { payment_status: "failed" }, "th-pay");
  const r = notice(sys, laterFrom, laterSubject, laterAt, later, model, "th-pay");
  relate(sys, [d, r].filter((id) => sys.evidence.has(sys.log.byObject(id)!.id)));
  return { sys, d, r };
}

test("E4 declined payment: needs_you → must_know only for a CONFIRMED receipt of the SAME reference, on the same subject", () => {
  const ok = pair(DECLINED, RECEIVED);
  assert.deepEqual(level(ok.sys, ok.d), { level: "quiet", reason: "NOTICE_SUPERSEDED" }, "Phase 3G: the same reference, received, both read: handled");
  assert.equal(canvas(ok.sys, SESSION).status, "CLEAR");
  const nm = pair(DECLINED, RECEIVED, {});
  assert.equal(level(nm.sys, nm.d).level, "quiet", "the model's silence is not disagreement on trusted machine mail");
  for (const [why, p] of [
    ["another invoice and amount", pair(DECLINED, "We've received your payment of EUR 12.00 for invoice INV-2026-0099. Thank you for your payment.")],
    ["the same amount, another invoice (review round 1, M2)", pair(DECLINED, "We've received your payment of EUR 49.00 for invoice INV-2026-0099. Thank you for your payment.")],
    ["the same amount, no reference at all", pair("Your payment of EUR 49.00 was declined.", "We've received your payment of EUR 49.00. Thank you for your payment.")],
    ["the decline was never read", pair(null, RECEIVED)],
    ["the payment was not read", pair(DECLINED, null)],
    ["model disagrees", pair(DECLINED, RECEIVED, { payment_status: "pending" })],
    ["received is older than the decline", pair(DECLINED, RECEIVED, { payment_status: "received" }, T(7))],
    ["a part payment for the same invoice", pair(DECLINED, "We received your partial payment for invoice INV-2026-0042. Thank you for your payment. A balance is still due.")],
  ] as const) assert.deepEqual([level(p.sys, p.d).level, canvas(p.sys, SESSION).status], ["needs_you", "NEEDS_YOU"], why);
  const s = build(); bot(s, BILL);
  const sus = notice(s, BILL, "Acme Workspace for example.org will be suspended", T(8), DECLINED, { payment_status: "failed" }, "th-s");
  const rs = notice(s, BILL, "Acme Workspace: We've received your payment for example.org", T(9), RECEIVED, { payment_status: "received" }, "th-s");
  relate(s, [sus, rs]);
  assert.equal(level(s, sus).level, "needs_you", "a suspension risk is not settled by a payment");
  const still = pair(DECLINED, `${RECEIVED} Action required: update your card before the next renewal.`);
  assert.equal(level(still.sys, still.d).level, "needs_you", "a body that still asks for action");
});

test("E5 security and account control: a body can raise, never lower; 'if this was you' is awareness, not proof", () => {
  const SEC = "no-reply@accounts.cloud.example";
  const s = build(); bot(s, SEC);
  const login = notice(s, SEC, "New login to Tracker", T(8), "New sign-in detected. If this wasn't you, please reset your password.", { action_required: "conditional" });
  assert.equal(level(s, login).level, "must_know");
  const urgent = notice(s, SEC, "New login to Console", T(8), "Action required: review this sign-in and reset your password now.", { action_required: "yes" });
  assert.deepEqual(level(s, urgent), { level: "needs_you", reason: "EVIDENCE_ACTION" });
  const off = notice(s, SEC, "Two-factor authentication was disabled", T(8), "You recently disabled two-step verification. No action is required if this was you.", { action_required: "no", initiated_by_user: "claimed" });
  assert.equal(level(s, off).level, "needs_you", "a body saying the user did it proves nothing");
  const sit = s.store.get(s.correlator.situationOf(s.log.byObject(off)!.id)!);
  assert.ok(decide(s, SESSION, { kind: "dismiss", situationId: sit.id }).ok);
  assert.equal(level(s, off).level, "quiet", "only the user's own word closes it");
});

test("E6 evidence never lowers an ask or a not-understood message, and malformed claims are not claims", () => {
  const silent = (): ExtractOutput => ({ asks: [], commitments: [], facts: [], answers: [], partyClaims: [] });
  const p = build(); p.model.extract = () => ({ ...silent(), asks: [{ topics: [], what: "Confirm the renewal", dueStated: false }] });
  arrive(p, [{ ...OBJECTS.m1!, objectId: "h1", containerId: "th-h1", author: MARTA, participants: [MARTA, SELF], title: "Renewal", body: "Sam, could you confirm the renewal? ZXCANARY300.", occurredAt: T(8) }]);
  const h = p.log.byObject("h1")!;
  p.evidence.set(h.id, combineEvidence(p, h, readBodyDeterministic(WORKING, CTX), { ...NONE, next_move: "other" }, READ));
  assert.equal(level(p, "h1").level, "needs_you");
  const u = build(); const store = bot(u, "no_reply@email.appstore.example");
  const x = notice(u, store, "Review of your ExampleApp (iOS) submission is complete.", T(8), WORKING, { next_move: "other" });
  assert.equal(level(u, x).level, "not_fully_understood");
  const bad = { ...u.evidence.get(u.log.byObject(x)!.id)![1]!, value: "the customer said they will pay tomorrow" };
  assert.equal(validEvidence(bad), false);
  assert.equal(validEvidence({ ...bad, value: "other", predicate: "owner" }), false);
});

test("E7 raising: one reader is enough, unless it contradicts itself or the other reader contradicts it (Phase 3A-C real read)", () => {
  const SEC = "no-reply@accounts.cloud.example";
  const lv = (det: string, model: Partial<ModelEvidence> | null, subject = "Security alert") => { const s = build(); bot(s, SEC); return level(s, notice(s, SEC, subject, T(8), det, model)).level; };
  assert.equal(lv("New sign-in. If this wasn't you, secure your account.", { next_move: "user", action_required: "conditional" }), "must_know");
  assert.equal(lv("Hello.", { next_move: "user", action_required: "no" }), "must_know");
  assert.equal(lv("Action required: review this sign-in.", { action_required: "no" }), "must_know");
  assert.equal(lv("Action required: review this sign-in.", { action_required: "conditional" }), "must_know");
  assert.equal(lv("Action required: review this sign-in.", null), "needs_you");
  assert.equal(lv("Action required: review this sign-in.", { action_required: "yes" }), "needs_you");
  assert.equal(lv("Hello.", { action_required: "yes" }), "needs_you");
  assert.equal(lv("Hello.", { next_move: "user" }), "needs_you", "your move, nothing said against it");
  assert.equal(lv(ASKING, { next_move: "other" }), "must_know", "the other reader says the vendor owns the move: not shown either way");
  assert.equal(lv("Action required: confirm your details by 10 October 2026. If you did not request this, contact us.", { action_required: "yes" }), "needs_you", "a footer does not veto the model's 'act'");
  const q = build(); const shop = bot(q, "no-reply@portal.example");
  arrive(q, [{ ...OBJECTS.m1!, objectId: "q1", containerId: "th-q1", author: shop, participants: [shop, SELF], title: "Your weekly digest", body: "x", occurredAt: T(8) }]);
  const qe = q.log.byObject("q1")!;
  assert.equal(level(q, "q1").level, "quiet");
  q.evidence.set(qe.id, combineEvidence(q, qe, readBodyDeterministic("Action required: confirm your tax details by the end of the week.", CTX), { ...NONE, action_required: "yes" }, READ));
  assert.deepEqual(level(q, "q1"), { level: "needs_you", reason: "EVIDENCE_ACTION" }, "a routine header whose body says act is raised, never left quiet");
});

test("E8 review round 1: foreign or later mail cannot settle; a later failure blocks; a due deferral is not lowered", () => {
  // H2: a different organisation's receipt in the same thread, even confirmed and naming the same invoice.
  const foreign = pair(DECLINED, RECEIVED, { payment_status: "received" }, T(9), "no-reply@othervendor.example", "Your payment receipt");
  assert.equal(level(foreign.sys, foreign.d).level, "needs_you");
  // H2: the same organisation, but another subject (another product's billing state) is not this decline's receipt.
  const product = pair(DECLINED, RECEIVED, { payment_status: "received" }, T(9), BILL, "Acme Domains: We've received your payment for example.org");
  assert.equal(level(product.sys, product.d).level, "needs_you");
  // M3: a body that says "failed" after the matching receipt keeps the decline in front of the user.
  const later = pair(DECLINED, RECEIVED);
  notice(later.sys, BILL, "Acme Workspace: Your invoice is available for example.org", T(10), "Your payment of EUR 49.00 for invoice INV-2026-0042 was declined again.", { payment_status: "failed" }, "th-pay");
  assert.equal(level(later.sys, later.d).level, "needs_you");
  // M2: one receipt for INV-0041 does not settle a second decline for INV-0042 of the same amount.
  const two = build(); bot(two, BILL);
  const d1 = notice(two, BILL, "Acme Workspace: Payment was declined for example.org", T(7), "Your payment of EUR 49.00 for invoice INV-2026-0041 was declined.", { payment_status: "failed" }, "th-two");
  const d2 = notice(two, BILL, "Acme Workspace: Payment was declined for example.org", T(8), DECLINED, { payment_status: "failed" }, "th-two");
  const r2 = notice(two, BILL, "Acme Workspace: We've received your payment for example.org", T(9), "We've received your payment of EUR 49.00 for invoice INV-2026-0041. Thank you for your payment.", { payment_status: "received" }, "th-two");
  relate(two, [d1, d2, r2]);
  assert.equal(level(two, d2).level, "needs_you");
  // M1: a deferral that came due on a payment Situation needs the user, before and after the timer turn.
  const df = pair(DECLINED, RECEIVED);
  const sid = df.sys.store.get(df.sys.correlator.situationOf(df.sys.log.byObject(df.d)!.id)!).id;
  assert.ok(decide(df.sys, SESSION, { kind: "defer", situationId: sid, until: new Date(df.sys.clock.nowMs() + 3_600_000).toISOString() }).ok);
  df.sys.clock.advance(2 * 3_600_000);
  for (const a of ["acc-gmail", "acc-teams", "acc-cal", "acc-files"]) df.sys.leases.renew(a, a === "acc-gmail" ? "gmail" : a === "acc-teams" ? "teams" : a === "acc-cal" ? "google_calendar" : "files");
  assert.deepEqual(level(df.sys, df.d), { level: "needs_you", reason: "DEFER_DUE" });
  wake(df.sys);
  assert.deepEqual(level(df.sys, df.d), { level: "needs_you", reason: "DEFER_DUE" }, "after the timer turn too");
});

test("E9 review round 2: a deferral survives new payment mail; 'mentions the reference' is not 'pays it'; money still owed; later unread mail", () => {
  // M-a: defer the decline, then the matching receipt arrives during the deferral; when the date comes it needs the user.
  const sys = build(); bot(sys, BILL);
  const d = notice(sys, BILL, "Acme Workspace: Payment was declined for example.org", T(8), DECLINED, { payment_status: "failed" }, "th-ma");
  const sid = sys.store.get(sys.correlator.situationOf(sys.log.byObject(d)!.id)!).id;
  assert.ok(decide(sys, SESSION, { kind: "defer", situationId: sid, until: new Date(sys.clock.nowMs() + 3 * 3_600_000).toISOString() }).ok);
  sys.clock.advance(3_600_000);
  for (const a of ["acc-gmail", "acc-teams", "acc-cal", "acc-files"]) sys.leases.renew(a, a === "acc-gmail" ? "gmail" : a === "acc-teams" ? "teams" : a === "acc-cal" ? "google_calendar" : "files");
  const r = notice(sys, BILL, "Acme Workspace: We've received your payment for example.org", "2026-10-01T10:00:00.000Z", RECEIVED, { payment_status: "received" }, "th-ma");
  relate(sys, [d, r]);
  sys.clock.advance(3 * 3_600_000);
  for (const a of ["acc-gmail", "acc-teams", "acc-cal", "acc-files"]) sys.leases.renew(a, a === "acc-gmail" ? "gmail" : a === "acc-teams" ? "teams" : a === "acc-cal" ? "google_calendar" : "files");
  assert.deepEqual(level(sys, d), { level: "needs_you", reason: "DEFER_DUE" });
  wake(sys);
  assert.deepEqual(level(sys, d), { level: "needs_you", reason: "DEFER_DUE" }, "after the timer turn too");
  // M-b: a receipt for another invoice that merely MENTIONS the declined one; a receipt naming two invoices.
  for (const body of ["Thank you for your payment of EUR 12.00 for invoice INV-2026-0099. Invoice INV-2026-0042 has not been paid yet.",
    "Thank you for your payment of EUR 49.00 for invoice INV-2026-0042. Your next invoice INV-2026-0043 will be charged on 1 November 2026."]) {
    const p = pair(DECLINED, body);
    assert.equal(level(p.sys, p.d).level, "needs_you", body);
  }
  // M-c: wordings of a part payment or money still owed, with the same invoice.
  for (const tail of ["EUR 29.00 remains to be paid.", "This was your first instalment.", "Balance: EUR 29.00", "The unpaid balance of EUR 29.00 is due on 1 November 2026.", "We have received your deposit."]) {
    const p = pair(DECLINED, `We've received your payment of EUR 49.00 for invoice INV-2026-0042. ${tail}`);
    assert.equal(level(p.sys, p.d).level, "needs_you", tail);
  }
  // L1: a later body whose reading collapsed but whose pattern codes say "declined", or a later mail nobody has read.
  const later = pair(DECLINED, RECEIVED);
  notice(later.sys, BILL, "Acme Workspace: Your invoice is available for example.org", T(10), "Your payment was declined. Amount due: EUR 49.00.", null, "th-pay");
  assert.equal(level(later.sys, later.d).level, "needs_you", "an unread later message could say anything");
  const coded = pair(DECLINED, RECEIVED);
  notice(coded.sys, BILL, "Acme Workspace: Your invoice is available for example.org", T(10), "Your payment was declined. Amount due: EUR 49.00.", {}, "th-pay");
  assert.equal(level(coded.sys, coded.d).level, "needs_you", "the pattern code alone blocks it");
});
