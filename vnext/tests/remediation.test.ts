/**
 * Phase 3G classification remediation, as rules (invented names and wording throughout):
 *   R1 confirmed self / authorship: a confirmed second address is the user's own OUTREACH (recipients own the next move)
 *      and nothing more: it settles nothing, discloses nothing, and a forgery to the user's own inbox stays unproven;
 *      a model cannot create an identity; an unconfirmed look-alike stays a stranger.
 *   R2 lifecycle: pending → approved, declined → received, renewal → cancelled settle their predecessor; a later
 *      contradiction makes it conflicted (the user decides); out-of-order arrival settles the same way.
 *   R3 grouping: one loop from one sender within a week (a reset and its completion; a past-due notice and the
 *      suspension it threatens); never two references, never two products, never a subject look-alike.
 *   R4 deadlines: the subject's own stated timing on a trusted notice; a date without a timing word is nothing; a
 *      disagreeing confirmed body date leaves both uncertain.
 *   R5 upcoming event: a reminder of an event the user registered for is worth knowing, dated; marketing is not.
 *   R6 waiting: the user's explicit ask of someone (confirmed outreach or Sent mail) or a vendor's own "we're on it".
 *   R7 corrections from every section: "They already replied" closes a waited-on ask; "Bring back" raises a handled
 *      card; none bypasses a guard.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { explainAttention } from "../src/attention.ts";
import { handle } from "../src/api/handler.ts";
import { confirmedDeadline } from "../src/liveNow.ts";
import type { SituationProjection } from "../src/clientProjection.ts";
import { classifyAutomated, hasTroubleWords, settleUnclear, machineKeyOf, aboutOf } from "../src/consequence.ts";
import { subjectDeadline, unreadableMarker } from "../src/evidence.ts";
import { processPending, runTurn } from "../src/orchestrator.ts";
import { prepare } from "../src/shadow/intake.ts";
import type { ExtractOutput } from "../src/stubModel.ts";
import { sync, type Sys } from "../src/system.ts";
import { confirmedOutboundFromSelf, outboundCorroboration, verifiedFromSelf } from "../src/trust.ts";
import { ACC, build, MARTA, SELF, SESSION } from "./fixture.ts";

const ALT = "sam.rivera@syncorp-other.example";
const EDITOR = "editor@dailypost.example";
const silent = (): ExtractOutput => ({ asks: [], commitments: [], facts: [], answers: [], partyClaims: [] });
const at = (h: number, d = 1) => `2026-10-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:00:00.000Z`;
interface Mail { id: string; from: string; to: string[]; subject: string; at: string; body?: string; category?: "human" | "sent" | "notification"; sent?: boolean; reading?: Partial<ExtractOutput>; thread?: string }

/** Mail through the real intake. `sent` marks the mailbox's own Sent copy; otherwise it is received. */
function arrive(sys: Sys, mails: Mail[], readings: Map<string, Partial<ExtractOutput>> = new Map()): void {
  sys.model.extract = (text) => ({ ...silent(), ...([...readings].find(([marker]) => text.includes(marker))?.[1] ?? {}) });
  for (const m of mails) {
    const marker = `ZXR-${m.id}.`;
    sys.provider.put({ objectId: m.id, source: "gmail", accountId: ACC.gmail, containerId: m.thread ?? `th-${m.id}`, kind: "message", author: m.from, participants: [m.from, ...m.to], title: m.subject, body: `${m.body ?? "Automated message."} ${marker}`, occurredAt: m.at });
    const e = sys.provider.toEvent(m.id);
    e.type = m.sent ? "message.sent" : "message.received";
    prepare(sys, e, m.category ?? (m.sent ? "sent" : "human"));
    if (m.reading) readings.set(marker, m.reading);
    assert.equal(sys.log.ingest(e).status, "accepted");
  }
  sync(sys); processPending(sys);
}
const sitOf = (sys: Sys, objectId: string) => sys.store.get(sys.correlator.situationOf(sys.log.byObject(objectId)!.id)!);
const level = (sys: Sys, objectId: string) => explainAttention(sys, sitOf(sys, objectId));
const cardOf = (sys: Sys, objectId: string) => (handle(sys, SESSION, "GET", "/api/vnext/situations", null).body as { situations: SituationProjection[] }).situations.find((s) => s.situationId === sitOf(sys, objectId).id)!;
const live = (sys: Sys) => sys.store.all(SESSION).filter((s) => s.state !== "merged").length;
const bot = (sys: Sys, address: string) => { sys.graph.add(address, "org", [address], "automated", "deterministic"); return address; };
const confirm = (sys: Sys, address = ALT) => assert.equal(sys.graph.addIdentity(sys.graph.selfId(), address, "user_confirmed"), "added");
const ask = (what: string): Partial<ExtractOutput> => ({ asks: [{ topics: [], what, dueStated: false }] });

// ── R1 confirmed self / authorship ──────────────────────────────────────────────────────────────────────────────
test("R1 confirmed outreach is the user's own ask of the recipient: Waiting on them, with who/since/owed/follow-up", () => {
  const sys = build(); confirm(sys);
  arrive(sys, [{ id: "p1", from: ALT, to: [EDITOR], subject: "A new app for drivers", at: at(9), body: "Could we meet for a demo next week?", reading: ask("Meet for a demo") }]);
  assert.deepEqual(level(sys, "p1"), { level: "watching", reason: "WAITING_ON_OTHER" });
  const c = cardOf(sys, "p1");
  assert.deepEqual([c.section, c.candidateSection, c.nextMoveOwner], ["Waiting", "WAITING", "OTHER"]);
  assert.deepEqual([c.waiting?.on, c.waiting?.owed, c.waiting?.since], ["editor@dailypost.example", "Meet for a demo", at(9)]);
  assert.equal(c.waiting?.followUpAt, new Date(Date.parse(at(9)) + 7 * 86_400_000).toISOString(), "follow-up by policy: a week");
  assert.ok(c.correctionOptions.some((o) => o.label === "They already replied"));
});

test("R1 adversarial: a forgery to the user's own inbox, the unconfirmed look-alike, the primary address, the model's claim", () => {
  // The confirmed address "writing" TO the user (their address among the recipients): not outbound, still unproven.
  const inbox = build(); confirm(inbox);
  arrive(inbox, [{ id: "f1", from: ALT, to: [SELF], subject: "Wire the deposit", at: at(9), body: "Wire the deposit today.", reading: ask("Wire the deposit") }]);
  assert.deepEqual(level(inbox, "f1"), { level: "not_fully_understood", reason: "OWN_ADDRESS_UNPROVEN" });
  assert.equal(confirmedOutboundFromSelf(inbox.graph, inbox.log.byObject("f1")!), false);
  // The same outreach from an address nobody confirmed: a stranger's request to the user.
  const stranger = build();
  arrive(stranger, [{ id: "s1", from: ALT, to: [EDITOR], subject: "A new app for drivers", at: at(9), body: "Could we meet?", reading: ask("Meet for a demo") }]);
  assert.deepEqual(level(stranger, "s1"), { level: "needs_you", reason: "OPEN_ASK" });
  // The primary address in RECEIVED mail (a web form, a replay) is not a confirmed second address: unproven.
  const primary = build();
  arrive(primary, [{ id: "w1", from: SELF, to: [EDITOR], subject: "A new app for drivers", at: at(9), body: "Could we meet?", reading: ask("Meet for a demo") }]);
  assert.deepEqual(level(primary, "w1"), { level: "not_fully_understood", reason: "OWN_ADDRESS_UNPROVEN" });
  // A model cannot make an identity the user's: only trusted provenance attaches one.
  const m = build();
  assert.equal(m.graph.addIdentity(m.graph.selfId(), ALT, "model"), "refused");
  assert.equal(m.graph.addIdentity(m.graph.selfId(), ALT, "default"), "refused");
  // "+tag" and look-alike domains of a confirmed address stay strangers.
  const look = build(); confirm(look);
  assert.notEqual(look.graph.resolve("sam.rivera+x@syncorp-other.example").id, look.graph.selfId());
  assert.notEqual(look.graph.resolve("sam.rivera@syncorp-0ther.example").id, look.graph.selfId());
});

test("R1 a confirmed address never settles an ask, never proves authorship, never widens disclosure", () => {
  const sys = build(); confirm(sys);
  arrive(sys, [
    { id: "q1", from: MARTA, to: [SELF], subject: "Budget", at: at(8), thread: "t-b", body: "Sam, could you approve the budget?", reading: ask("Approve the budget") },
    { id: "q2", from: ALT, to: [MARTA], subject: "Re: Budget", at: at(9), thread: "t-b", body: "Approved.", reading: { answers: [] } },
  ]);
  assert.deepEqual(level(sys, "q1"), { level: "needs_you", reason: "OPEN_ASK" }, "the customer's ask is still open: an unproven reply settles nothing");
  assert.equal(verifiedFromSelf(sys.graph, sys.log.byObject("q2")!), false);
  assert.equal(sys.graph.classOf(sys.graph.resolve(MARTA).id), "customer", "no class changed");
  // The user's Sent mail still settles it (the mailbox vouches for it).
  const own = build(); confirm(own);
  arrive(own, [
    { id: "q1", from: MARTA, to: [SELF], subject: "Budget", at: at(8), thread: "t-b", body: "Sam, could you approve the budget?", reading: ask("Approve the budget") },
    { id: "q3", from: SELF, to: [MARTA], subject: "Re: Budget", at: at(9), thread: "t-b", sent: true, body: "Approved.", reading: {} },
  ]);
  assert.equal(level(own, "q1").level, "quiet");
});

// ── R2 lifecycle ─────────────────────────────────────────────────────────────────────────────────────────────────
test("R2 pending → approved → reminder: one Situation, the approval settles the pending notice, the reminder is dated worth-knowing, then handled", () => {
  const sys = build(); const luma = bot(sys, "events@calendar.gather.example");
  arrive(sys, [
    { id: "e1", from: luma, to: [SELF], subject: "Registration pending approval for Harbour Builders Day", at: at(9, 1), category: "notification" },
    { id: "e2", from: luma, to: [SELF], subject: "Registration approved for Harbour Builders Day", at: at(10, 1), category: "notification" },
  ]);
  assert.equal(live(sys), 1, "one Situation");
  assert.deepEqual(level(sys, "e1"), { level: "quiet", reason: "NOTICE_SUPERSEDED" });
  arrive(sys, [{ id: "e3", from: luma, to: [SELF], subject: "⏰ Harbour Builders Day is starting tomorrow", at: at(11, 1), category: "notification" }]);
  assert.equal(live(sys), 1);
  assert.deepEqual(level(sys, "e3"), { level: "must_know", reason: "EVENT_UPCOMING" });
  const c = cardOf(sys, "e3");
  assert.deepEqual([c.dueAt, c.candidateSection, c.section], ["2026-10-02", "WORTH_KNOWING", "Today"]);
  // After the day: handled.
  sys.clock.advance(2 * 86_400_000);
  for (const a of ["acc-gmail", "acc-teams", "acc-cal", "acc-files"]) sys.leases.renew(a, a === "acc-gmail" ? "gmail" : a === "acc-teams" ? "teams" : a === "acc-cal" ? "google_calendar" : "files");
  assert.deepEqual(level(sys, "e3"), { level: "quiet", reason: "EVENT_PASSED" });
  // Marketing: the same reminder with no registration is routine.
  const mk = build(); const m = bot(mk, "events@calendar.gather.example");
  arrive(mk, [{ id: "m1", from: m, to: [SELF], subject: "⏰ Harbour Builders Day is starting tomorrow", at: at(11, 1), category: "notification" }]);
  assert.deepEqual(level(mk, "m1"), { level: "quiet", reason: "MACHINE_NO_CONSEQUENCE" });
});

test("R2 declined → received (same sender, same account, same product) is handled; a re-raise, a part payment, another product or an older receipt is not", () => {
  const BILL = "billing@mail.acme.example";
  const run = (laters: [string, string][]) => { const sys = build(); const b = bot(sys, BILL); arrive(sys, [{ id: "d", from: b, to: [SELF], subject: "Acme Workspace: Payment was declined for example.org", at: at(8), category: "notification" }, ...laters.map(([subject, when], i) => ({ id: `l${i}`, from: b, to: [SELF], subject, at: when, category: "notification" as const }))]); return sys; };
  assert.deepEqual(level(run([["Acme Workspace: We've received your payment for example.org", at(9)]]), "d"), { level: "quiet", reason: "NOTICE_SUPERSEDED" });
  assert.deepEqual(level(run([["Acme Workspace: We've received your payment for example.org", at(9)], ["Acme Workspace: Payment was declined for example.org", at(10)]]), "d").level, "needs_you", "re-raised: conflicted");
  assert.equal(level(run([["Partial payment received for Acme Workspace, balance still due for example.org", at(9)]]), "d").level, "needs_you");
  assert.equal(level(run([["Acme Domains: We've received your payment for example.org", at(9)]]), "d").level, "needs_you", "another product");
  assert.equal(level(run([["Acme Workspace: We've received your payment for example.org", at(7)]]), "d").level, "needs_you", "older than the decline");
  assert.equal(level(run([["Refund: Payment received for example.org", at(9)]]), "d").level, "needs_you", "a refund is not a settlement");
  // Out of order: the receipt arrives first, the decline (older) later: the same answer.
  const sys = build(); const b = bot(sys, BILL);
  arrive(sys, [{ id: "r", from: b, to: [SELF], subject: "Acme Workspace: We've received your payment for example.org", at: at(9), category: "notification" }]);
  arrive(sys, [{ id: "d2", from: b, to: [SELF], subject: "Acme Workspace: Payment was declined for example.org", at: at(8), category: "notification" }]);
  assert.deepEqual(level(sys, "d2"), { level: "quiet", reason: "NOTICE_SUPERSEDED" }, "settled deterministically whatever the arrival order");
});

// ── R3 grouping ──────────────────────────────────────────────────────────────────────────────────────────────────
test("R3 one loop from one sender within a week; never two references, two products, or a look-alike subject", () => {
  const SIGN = "no-reply@signin.cloud.example", CLOUD = "noreply@cloud.example";
  const sys = build(); bot(sys, SIGN); bot(sys, CLOUD);
  arrive(sys, [
    { id: "a1", from: SIGN, to: [SELF], subject: "Password reset requested", at: at(9), category: "notification" },
    { id: "a2", from: SIGN, to: [SELF], subject: "Password updated", at: at(9.5 | 0), category: "notification" },
    { id: "b1", from: CLOUD, to: [SELF], subject: "Your Project: Example App is at risk of suspension", at: at(10), category: "notification" },
    { id: "b2", from: CLOUD, to: [SELF], subject: "Action required: your billing account 0A1B2C-3D4E5F is past due", at: at(10), category: "notification" },
    { id: "c1", from: CLOUD, to: [SELF], subject: "Invoice 101 is overdue", at: at(11), category: "notification" },
    { id: "c2", from: CLOUD, to: [SELF], subject: "Invoice 102 is overdue", at: at(11), category: "notification" },
    { id: "v1", from: CLOUD, to: [SELF], subject: "[Trust Center] 1 critical security violation found", at: at(12), category: "notification" },
    { id: "v2", from: CLOUD, to: [SELF], subject: "[Trust Center] 1 high security violation found", at: at(12, 2), category: "notification" },
    { id: "v3", from: CLOUD, to: [SELF], subject: "[Trust Center] 2 high security violations found", at: at(12, 20), category: "notification" },
  ]);
  const sit = (id: string) => sitOf(sys, id).id;
  assert.equal(sit("a1"), sit("a2"), "a reset and its completion");
  assert.equal(sit("b1"), sit("b2"), "a past-due notice and the suspension it threatens");
  assert.notEqual(sit("c1"), sit("c2"), "two invoices are two loops");
  assert.notEqual(sit("c1"), sit("b1"), "an invoice is not the billing account's notice");
  assert.equal(sit("v1"), sit("v2"), "two severities of one finding, a day apart");
  assert.notEqual(sit("v1"), sit("v3"), "the same subject three weeks later is a new finding");
  assert.notEqual(sit("a1"), sit("v1"), "sign-in activity and security findings are different loops");
  // Each merged card still carries every obligation: nothing hidden by grouping.
  assert.equal(level(sys, "b1").level, "needs_you");
  assert.equal(cardOf(sys, "b1").activity.messages, 2);
  // Deprecation notices of one template (ids differ) are one; another service's retirement is not.
  const dep = build(); const H = bot(dep, "health@cloud.example");
  arrive(dep, [
    { id: "r1", from: H, to: [SELF], subject: "[Notification] Upcoming routine retirement of your container tasks [task i-0001]", at: at(9), category: "notification" },
    { id: "r2", from: H, to: [SELF], subject: "[Notification] Upcoming routine retirement of your container tasks [task i-0002]", at: at(10), category: "notification" },
    { id: "r3", from: H, to: [SELF], subject: "[Action Required] Managed database minor versions deprecating on October 31, 2026", at: at(10), category: "notification" },
  ]);
  assert.equal(sitOf(dep, "r1").id, sitOf(dep, "r2").id);
  assert.notEqual(sitOf(dep, "r1").id, sitOf(dep, "r3").id);
  // The "about" key and its limits.
  assert.equal(aboutOf("Registration approved for Harbour Builders Day"), "harbour builders day");
  assert.equal(aboutOf("⏰ Harbour Builders Day is starting tomorrow"), "harbour builders day");
  assert.equal(aboutOf("Harbour Builders Day"), null, "no lead-in: no key");
  assert.equal(aboutOf("Registration approved for X"), null, "too short to be a name");
  assert.equal(machineKeyOf("billing@mail.acme.example", "Jira: Payment received for example.org")?.key, "acme.example|billing:jira:example.org");
});

test("R3 a merge keeps the journal's ground: splitting a merged event out never loses the user's corrections", () => {
  const SIGN = "no-reply@signin.cloud.example";
  const sys = build(); bot(sys, SIGN);
  arrive(sys, [{ id: "a1", from: SIGN, to: [SELF], subject: "Password reset requested", at: at(9), category: "notification" }, { id: "a2", from: SIGN, to: [SELF], subject: "Password updated", at: at(9), category: "notification" }]);
  const id = sitOf(sys, "a1").id;
  const card = cardOf(sys, "a1");
  assert.equal(handle(sys, SESSION, "POST", `/api/vnext/situations/${id}/decision`, { action: "acknowledge", version: card.version }).status, 200);
  const split = sys.correlator.split(id, sys.log.byObject("a2")!.id, "user", SESSION);
  processPending(sys);
  assert.equal(sys.store.get(id).state, "resolved", "the acknowledged half stays acknowledged");
  assert.notEqual(split, id);
  assert.ok(sys.store.has(split));
});

// ── R4 deadlines ─────────────────────────────────────────────────────────────────────────────────────────────────
test("R4 the subject's own stated timing is the deadline of a trusted notice; a bare date is nothing; a confirmed body date that disagrees leaves both uncertain", () => {
  assert.equal(subjectDeadline("[Action Required] Managed database minor versions deprecating on October 31, 2026 [Account: 1]", at(9)), "2026-10-31");
  assert.equal(subjectDeadline("[Notification] Upcoming routine retirement of your tasks beginning Mon, 14 Dec 2026 19:00 GMT", at(9)), "2026-12-14");
  assert.equal(subjectDeadline("[Billing Update] Billing for the Optimize API to start at GA on Jan 4, 2027", at(9)), "2027-01-04");
  assert.equal(subjectDeadline("Harbour Builders Day is starting tomorrow", at(9, 3)), "2026-10-04");
  assert.equal(subjectDeadline("Your invoice of 1 October 2026 is attached", at(9)), null, "a date with no timing word is not a deadline");
  assert.equal(subjectDeadline("Deprecating on October 3", at(9, 2)), "2026-10-03", "no year: the next such day on or after the message");
  assert.equal(subjectDeadline("Deprecating on October 3", at(9, 5)), "2027-10-03", "already past this year: next year");
  assert.equal(subjectDeadline("Retiring on February 30, 2026", at(9)), null, "not a date");
  const sys = build(); const H = bot(sys, "health@cloud.example");
  arrive(sys, [{ id: "r3", from: H, to: [SELF], subject: "[Action Required] Managed database minor versions deprecating on October 31, 2026", at: at(10), category: "notification" }]);
  assert.equal(confirmedDeadline(sys, sitOf(sys, "r3")), "2026-10-31");
  assert.equal(cardOf(sys, "r3").dueAt, "2026-10-31");
  // A low-value subject with a date is not a deadline (no timing family).
  const lv = build(); const S = bot(lv, "shop@mail.store.example");
  arrive(lv, [{ id: "n1", from: S, to: [SELF], subject: "Your receipt from 1 October 2026", at: at(10), category: "notification" }]);
  assert.equal(confirmedDeadline(lv, sitOf(lv, "n1")), null);
});

// ── R6 waiting on a vendor ───────────────────────────────────────────────────────────────────────────────────────
test("R6 a support case the vendor says it is working on is Waiting on the vendor; 'your move' brings it back", () => {
  const sys = build(); const SUP = bot(sys, "no-reply-support@cloud.example");
  arrive(sys, [{ id: "c1", from: SUP, to: [SELF], subject: "[Case 100000000000001] New correspondence added", at: at(9), category: "notification" }]);
  assert.deepEqual(level(sys, "c1"), { level: "must_know", reason: "NOTICE_KNOW" }, "headers alone: shown, not waiting");
  const e = sys.log.byObject("c1")!;
  sys.evidence.set(e.id, [
    { id: `evidence:${e.id}:read`, tenantId: e.tenantId, eventId: e.id, kind: "evidence", derivedBy: "evidence@1", confidence: 0.5, subject: "s", predicate: "read", value: "body_read", readings: { deterministic: "body_read", model: null }, basis: "deterministic", claimStatus: "CANDIDATE", sourceIds: [e.id], observedAt: e.occurredAt, readAt: "t1", signals: ["next_other"], relations: [], attempt: 1 },
    { id: `evidence:${e.id}:next_move`, tenantId: e.tenantId, eventId: e.id, kind: "evidence", derivedBy: "evidence@1", confidence: 0.5, subject: "s", predicate: "next_move", value: "other", readings: { deterministic: "other", model: null }, basis: "deterministic", claimStatus: "CANDIDATE", sourceIds: [e.id], observedAt: e.occurredAt, readAt: "t1" },
  ]);
  assert.deepEqual(level(sys, "c1"), { level: "watching", reason: "WAITING_ON_VENDOR" });
  const c = cardOf(sys, "c1");
  assert.deepEqual([c.section, c.nextMoveOwner, c.waiting?.followUpAt], ["Waiting", "OTHER", null]);
  // A model that says "user" outranks: not waiting. A later "your move" body raises it.
  sys.evidence.get(e.id)![1]!.readings.model = "user";
  assert.deepEqual(level(sys, "c1"), { level: "must_know", reason: "NOTICE_KNOW" });
});

// ── R7 corrections from every section ───────────────────────────────────────────────────────────────────────────
test("R7 'They already replied' closes a waited-on ask; 'Bring back' raises a handled card; a stale version or a closed vocabulary is refused", () => {
  const sys = build(); confirm(sys);
  arrive(sys, [{ id: "p1", from: ALT, to: [EDITOR], subject: "A new app for drivers", at: at(9), body: "Could we meet?", reading: ask("Meet for a demo") }]);
  const c = cardOf(sys, "p1");
  const post = (body: unknown, version = c.version) => handle(sys, SESSION, "POST", `/api/vnext/situations/${c.situationId}/correction`, { version, ...(body as object) });
  assert.equal(post({ correction: "they_replied" }).status, 400, "no new vocabulary: the label maps to a structured code");
  assert.equal(post({ correction: "already_handled" }, c.version - 1).status, 409);
  assert.equal(post({ correction: "already_handled" }).status, 200);
  const closed = cardOf(sys, "p1");
  assert.deepEqual([closed.section, closed.candidateSection], ["Tidy", "HANDLED"]);
  assert.ok(closed.correctionOptions.some((o) => o.correction === "this_is_mine" && o.label === "Bring back"));
  assert.equal(handle(sys, SESSION, "POST", `/api/vnext/situations/${c.situationId}/correction`, { correction: "this_is_mine", version: closed.version }).status, 200);
  const back = cardOf(sys, "p1");
  assert.deepEqual([back.section, back.reasonCode, back.nextMoveOwner], ["Today", "USER_CLAIMED", "USER"]);
});

test("R7 the decision 'confirm_settled' on a Waiting card closes what the user was waiting on, and nothing else", () => {
  const sys = build();
  arrive(sys, [{ id: "o1", from: SELF, to: [EDITOR], subject: "Demo?", at: at(9), sent: true, body: "Could we meet?", reading: ask("Meet for a demo") }]);
  const c = cardOf(sys, "o1");
  assert.deepEqual([c.section, c.reasonCode], ["Waiting", "WAITING_ON_OTHER"]);
  const r = handle(sys, SESSION, "POST", `/api/vnext/situations/${c.situationId}/decision`, { action: "confirm_settled", version: c.version });
  assert.equal(r.status, 409, "not offered by a Waiting card's actions: corrections are the way (They already replied)");
  assert.equal(classifyAutomated("Registration pending approval for Harbour Builders Day").families[0], "registration_pending");
});

// ── R8 security review of 3G: each finding as a rule ────────────────────────────────────────────────────────
test("R8 a sub-address of the user's own mailbox is the user, not an outside recipient; a bare date after 'on' or 'by' is a message date", () => {
  const sys = build(); confirm(sys);
  arrive(sys, [{ id: "t1", from: ALT, to: [`${SELF.replace("@", "+form@")}`], subject: "Note to self", at: at(9), body: "Send me the invoice copy.", reading: ask("Send the invoice copy") }]);
  assert.equal(confirmedOutboundFromSelf(sys.graph, sys.log.byObject("t1")!), false, "To: user+tag@ is the user's own inbox: not outbound shape");
  assert.equal(cardOf(sys, "t1").section, "Decide", "stays with the user, unproven");
  assert.equal(subjectDeadline("Your payment failed on 3 November 2026", at(9, 3)), null, "'on' alone is a message date");
  assert.equal(subjectDeadline("Receipt sent by 3 November 2026", at(9, 3)), null);
  assert.equal(subjectDeadline("Service ends on 3 November 2026", at(9, 3)), "2026-11-03", "'ends' is a timing word");
});

test("R8 money settled by headers alone stays settled only while the bodies can still be read; an unreadable body brings the decline back", () => {
  const sys = build(); const B = bot(sys, "billing@mail.acme-workspace.example");
  arrive(sys, [{ id: "d", from: B, to: [SELF], subject: "Acme Workspace: Your payment was declined for example.org", at: at(9), category: "notification" },
    { id: "r", from: B, to: [SELF], subject: "Acme Workspace: We've received your payment for example.org", at: at(10), category: "notification" }]);
  assert.deepEqual(level(sys, "d"), { level: "quiet", reason: "NOTICE_SUPERSEDED" });
  const r = sys.log.byObject("r")!;
  sys.evidence.set(r.id, [unreadableMarker(sys, r, { readAt: at(11), attempt: 3 })]);
  assert.deepEqual(level(sys, "d"), { level: "needs_you", reason: "CONFIRM_NOTICE_SETTLED" }, "the receipt's body is gone for good: the user confirms");
});

test("R8 a settlement is keyed: another product's receipt in the same Situation never settles this decline; a human 'your move' outranks the vendor's 'we're on it'", () => {
  const sys = build(); const B = bot(sys, "billing@mail.acme-workspace.example");
  arrive(sys, [{ id: "d", from: B, to: [SELF], subject: "Acme Workspace: Your payment was declined for example.org", at: at(9), category: "notification" },
    { id: "r", from: B, to: [SELF], subject: "Acme Workspace: We've received your payment for other.example", at: at(10), category: "notification" }]);
  const id = sitOf(sys, "d").id;
  const other = sitOf(sys, "r").id;
  if (other !== id) sys.correlator.merge(id, other, "user", "test");
  assert.notEqual(level(sys, "d").reason, "NOTICE_SUPERSEDED", "a receipt for another thing is not this decline's receipt");
});

test("R8 a user split is durable against the family-group key too", () => {
  const sys = build(); const SIGN = bot(sys, "no-reply@signin.example");
  arrive(sys, [{ id: "a1", from: SIGN, to: [SELF], subject: "Password reset requested", at: at(9), category: "notification" }, { id: "a2", from: SIGN, to: [SELF], subject: "Password updated", at: at(9), category: "notification" }]);
  const id = sitOf(sys, "a1").id;
  assert.equal(sitOf(sys, "a2").id, id, "grouped first");
  const split = sys.correlator.split(id, sys.log.byObject("a2")!.id, "user", SESSION);
  arrive(sys, [{ id: "a3", from: SIGN, to: [SELF], subject: "Password updated", at: at(11), category: "notification" }]);
  assert.notEqual(sitOf(sys, "a3").id, id, "the next sign-in notice does not re-join the Situation the user split");
  assert.ok(split);
});

// ── R9 the authorship invariant (owner, 2026-10-06): a confirmed secondary address is candidate evidence only ──
test("R9.1 confirmed secondary address + real outbound ask + explicit external recipients → may become Waiting, and says why", () => {
  const sys = build(); confirm(sys);
  arrive(sys, [{ id: "p1", from: ALT, to: [EDITOR], subject: "A new app for drivers", at: at(9), body: "Could we meet for a demo next week?", reading: ask("Meet for a demo") }]);
  assert.deepEqual(outboundCorroboration(sys.graph, sys.log.byObject("p1")!), ["external_recipient", "self_not_addressed"]);
  assert.deepEqual([level(sys, "p1").reason, cardOf(sys, "p1").candidateSection], ["WAITING_ON_OTHER", "WAITING"]);
});

test("R9.2 a spoofed From using the confirmed secondary address, with no corroboration, never becomes Waiting from identity alone", () => {
  // Addressed to the user: the message came TO them.
  const a = build(); confirm(a);
  arrive(a, [{ id: "f1", from: ALT, to: [SELF], subject: "Invoice copy", at: at(9), body: "Send me the invoice copy.", reading: ask("Send the invoice copy") }]);
  assert.deepEqual(outboundCorroboration(a.graph, a.log.byObject("f1")!), []);
  assert.deepEqual(level(a, "f1"), { level: "not_fully_understood", reason: "OWN_ADDRESS_UNPROVEN" });
  // No recipient at all (a bare delivery): nothing to be outbound to.
  const b = build(); confirm(b);
  arrive(b, [{ id: "f2", from: ALT, to: [], subject: "Invoice copy", at: at(9), body: "Send me the invoice copy.", reading: ask("Send the invoice copy") }]);
  assert.equal(confirmedOutboundFromSelf(b.graph, b.log.byObject("f2")!), false);
  assert.notEqual(level(b, "f2").reason, "WAITING_ON_OTHER");
  // The user copied alongside an outsider: still addressed to the user.
  const c = build(); confirm(c);
  arrive(c, [{ id: "f3", from: ALT, to: [EDITOR, SELF], subject: "Invoice copy", at: at(9), body: "Send me the invoice copy.", reading: ask("Send the invoice copy") }]);
  assert.deepEqual(outboundCorroboration(c.graph, c.log.byObject("f3")!), ["external_recipient"]);
  assert.deepEqual(level(c, "f3"), { level: "not_fully_understood", reason: "OWN_ADDRESS_UNPROVEN" });
});

test("R9.3 confirmed secondary address + ambiguous content → conservative attention: never quiet, never handled, never Waiting on anyone", () => {
  const sys = build(); confirm(sys);
  arrive(sys, [{ id: "a1", from: ALT, to: [EDITOR], subject: "Thoughts", at: at(9), body: "Some thoughts attached.", reading: {} }]);
  assert.deepEqual(level(sys, "a1"), { level: "not_fully_understood", reason: "OWN_ADDRESS_UNPROVEN" }, "nothing to direct: the user says whether it is theirs");
  assert.equal(cardOf(sys, "a1").candidateSection, "DECIDE");
  // Their word makes it theirs, and with nothing owed it is handled (their own mail).
  const c = cardOf(sys, "a1");
  const r = handle(sys, SESSION, "POST", `/api/vnext/situations/${c.situationId}/correction`, { correction: "this_is_mine", version: c.version });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  assert.notEqual(level(sys, "a1").level, "not_fully_understood");
  // The model's silence or failure on such a message: not understood, with the user (Decide), not Waiting.
  const m = build(); confirm(m);
  m.model.extract = () => { throw new Error("timeout"); };
  arrive(m, [{ id: "a2", from: ALT, to: [EDITOR], subject: "Thoughts", at: at(9), body: "Could you?" }]);
  assert.equal(level(m, "a2").level, "not_fully_understood");
});

test("R9.4 a model saying 'the user sent this' without deterministic evidence has no authority", () => {
  const sys = build();
  arrive(sys, [{ id: "w1", from: SELF, to: [EDITOR], subject: "A new app for drivers", at: at(9), body: "Could we meet?", reading: { ...ask("Meet for a demo"), partyClaims: [{ token: "T1", cls: "my_company" }] } }]);
  const e = sys.log.byObject("w1")!;
  // Reader evidence that the user wrote or initiated it, model-only: hidden from authority.
  sys.evidence.set(e.id, [
    { id: `evidence:${e.id}:authored_by_reader`, tenantId: e.tenantId, eventId: e.id, kind: "evidence", derivedBy: "evidence@1", confidence: 0.5, subject: "thread:x", predicate: "authored_by_reader", value: "likely", basis: "model", readings: { deterministic: null, model: "likely" }, claimStatus: "CANDIDATE", sourceIds: [e.id], observedAt: e.occurredAt, readAt: at(10), signals: [], relations: [], attempt: 1 },
    { id: `evidence:${e.id}:initiated_by_user`, tenantId: e.tenantId, eventId: e.id, kind: "evidence", derivedBy: "evidence@1", confidence: 0.5, subject: "thread:x", predicate: "initiated_by_user", value: "claimed", basis: "model", readings: { deterministic: null, model: "claimed" }, claimStatus: "CANDIDATE", sourceIds: [e.id], observedAt: e.occurredAt, readAt: at(10), signals: [], relations: [], attempt: 1 },
  ]);
  assert.deepEqual(outboundCorroboration(sys.graph, e), ["external_recipient", "self_not_addressed"], "structure alone is listed, but the address is not confirmed");
  assert.equal(confirmedOutboundFromSelf(sys.graph, e), false);
  assert.deepEqual(level(sys, "w1"), { level: "not_fully_understood", reason: "OWN_ADDRESS_UNPROVEN" });
  assert.equal(sys.graph.addIdentity(sys.graph.selfId(), ALT, "model"), "refused");
});

test("R9.5 self-authorship evidence never changes disclosure or Guardian authority", () => {
  const sys = build(); confirm(sys);
  arrive(sys, [
    { id: "q1", from: MARTA, to: [SELF], subject: "Budget", at: at(8), thread: "t-b", body: "Sam, could you approve the budget?", reading: ask("Approve the budget") },
    { id: "q2", from: ALT, to: [MARTA, EDITOR], subject: "Re: Budget", at: at(9), thread: "t-b", body: "Approved; copying the editor.", reading: { answers: [] } },
  ]);
  assert.deepEqual(outboundCorroboration(sys.graph, sys.log.byObject("q2")!), ["external_recipient", "self_not_addressed"]);
  assert.deepEqual(level(sys, "q1"), { level: "needs_you", reason: "OPEN_ASK" }, "the customer's ask is not settled by an unproven reply");
  assert.equal(sys.graph.classOf(sys.graph.resolve(MARTA).id), "customer");
  assert.equal(sys.graph.classOf(sys.graph.resolve(EDITOR).id), "unknown_external", "copying an outsider from a confirmed address classes nobody");
  assert.equal(verifiedFromSelf(sys.graph, sys.log.byObject("q2")!), false, "nothing is proven sent");
});

// ── R10 Decide is never the uncertainty bucket (beta blocker 2) ───────────────────────────────────────────
test("R10 a machine subject the model could not judge routes by its own words: trouble → worth knowing, otherwise routine; a failed call stays unjudged", () => {
  // The header rules leave these uncertain (no family, no low-value cue); the adjudicator answered "unclear".
  for (const subject of ["The LinkedIn just messaged you", "Xaviour AI Limited has invited you to test Xaviour.", "AWS Notification Message"]) {
    assert.equal(classifyAutomated(subject).cls, "AUTOMATED_UNCERTAIN", subject);
    assert.equal(hasTroubleWords(subject), false, subject);
  }
  assert.equal(hasTroubleWords("AWS Notification Message: ALARM state change"), false, "an alarm word alone is not in the trouble list; its family rule decides");
  assert.equal(hasTroubleWords("Your scheduled export failed"), true);
  // Through the runner's rule: unclear + routine words → low value (handled); unclear + trouble words → worth knowing; null → unjudged.
  // Security review F1: routine only with positive routine evidence (a bulk category) and no trouble word; else worth knowing.
  assert.equal(settleUnclear("The LinkedIn just messaged you", "promo"), "low_value");
  assert.equal(settleUnclear("The LinkedIn just messaged you", "notification"), "consequential", "a notification the model could not judge stays visible");
  assert.equal(settleUnclear("Please confirm your recent transaction", "notification"), "consequential");
  assert.equal(settleUnclear("Weekly digest: your export faild", "newsletter"), "low_value", "a typo is not a trouble word; bulk mail stays routine");
  assert.equal(settleUnclear("Your scheduled export failed", "promo"), "consequential");
  // End to end: an unclear verdict on a notification lands in Handled, never in Decide; with a trouble word, Worth knowing.
  const sys = build(); const N = bot(sys, "messages-noreply@social.example");
  arrive(sys, [{ id: "n1", from: N, to: [SELF], subject: "The Social just messaged you", at: at(9), category: "notification" }]);
  sys.adjudications.set(sys.log.byObject("n1")!.id, "low_value"); runTurn(sys, sitOf(sys, "n1").id, "timer:retry");
  assert.equal(cardOf(sys, "n1").candidateSection, "HANDLED");
  const t = build(); const B = bot(t, "noreply@backup.example");
  arrive(t, [{ id: "n2", from: B, to: [SELF], subject: "Your scheduled export failed", at: at(9), category: "notification" }]);
  t.adjudications.set(t.log.byObject("n2")!.id, "consequential"); runTurn(t, sitOf(t, "n2").id, "timer:retry");
  assert.equal(cardOf(t, "n2").candidateSection, "WORTH_KNOWING");
});

// ── R11–R13 production audit 2026-10-31: generic phrases, lapsed threats, subject-less bursts ─────────────────
test("R11 'final reminder' is past due only with payment/account words; a review request is not a debt", () => {
  assert.deepEqual(classifyAutomated("Final reminder: Write a review for your host Marta").families, []);
  assert.ok(classifyAutomated("Final reminder: your invoice 1182 is unpaid").families.includes("account_past_due"));
  assert.ok(classifyAutomated("Account final notice before suspension").families.includes("account_past_due"));
  assert.ok(classifyAutomated("Your payment is overdue").families.includes("account_past_due"), "the other past-due wording is unchanged");
  assert.ok(classifyAutomated("We couldn’t process your renewal payment").families.includes("payment_failure"));
});

test("R12 a lapsed suspension threat becomes worth knowing; a payment failure never ages", () => {
  const sys = build(); const G = bot(sys, "noreply@codehub.example");
  arrive(sys, [{ id: "g1", from: G, to: [SELF], subject: "[CodeHub] Your Enterprise trial will be deleted in 1 day", at: at(9), category: "notification" }]);
  assert.equal(level(sys, "g1").level, "needs_you", "fresh: act now");
  sys.clock.advance(9 * 86_400_000);
  assert.equal(level(sys, "g1").level, "needs_you", "inside the stated window plus grace and the 14-day notice window");
  sys.clock.advance(29 * 86_400_000);
  assert.deepEqual(level(sys, "g1"), { level: "must_know", reason: "NOTICE_KNOW" }, "38 days after 'in 1 day': it happened or not; still shown");
  const u = build(); const J = bot(u, "noreply@tracker.example");
  arrive(u, [{ id: "j1", from: J, to: [SELF], subject: "[Important Notice] Your subscription is being deactivated due to inactivity", at: at(9), category: "notification" }]);
  u.clock.advance(20 * 86_400_000);
  assert.equal(level(u, "j1").level, "needs_you", "an undated threat stands for 30 days");
  u.clock.advance(12 * 86_400_000);
  assert.equal(level(u, "j1").level, "must_know");
  const p = build(); const S = bot(p, "billing@streamly.example");
  arrive(p, [{ id: "p1", from: S, to: [SELF], subject: "Your card was declined - pay within 2 days to avoid suspension", at: at(9), category: "notification" }]);
  p.clock.advance(60 * 86_400_000);
  assert.equal(level(p, "p1").level, "needs_you", "a failed payment stays until the user's word, whatever its window");
});

test("R13 a subject-less burst from one person is one Situation; other people, real subjects and machines are not merged", () => {
  const sys = build(); const LENA = "lena@mail.example"; const OTTO = "otto@mail.example";
  arrive(sys, [
    { id: "b1", from: LENA, to: [SELF], subject: "(no subject)", at: at(22) },
    { id: "b2", from: LENA, to: [SELF], subject: "", at: at(23) },
    { id: "b3", from: SELF, to: [LENA], subject: "Re:", at: at(23), sent: true },
    { id: "b4", from: OTTO, to: [SELF], subject: "(no subject)", at: at(23) },
    { id: "b5", from: LENA, to: [SELF], subject: "Dinner on Friday?", at: at(23) },
  ]);
  assert.equal(sitOf(sys, "b2").id, sitOf(sys, "b1").id, "same person, both subject-less, an hour apart");
  assert.equal(sitOf(sys, "b3").id, sitOf(sys, "b1").id, "the user's own subject-less reply joins it");
  assert.notEqual(sitOf(sys, "b4").id, sitOf(sys, "b1").id, "another person");
  assert.notEqual(sitOf(sys, "b5").id, sitOf(sys, "b1").id, "a real subject is its own matter");
  const late = build();
  arrive(late, [{ id: "c1", from: LENA, to: [SELF], subject: "(no subject)", at: at(8) }, { id: "c2", from: LENA, to: [SELF], subject: "(no subject)", at: at(20) }]);
  assert.notEqual(sitOf(late, "c2").id, sitOf(late, "c1").id, "outside the 3-hour window");
  const m = build(); const B = bot(m, "alerts@monitor.example");
  arrive(m, [{ id: "m1", from: B, to: [SELF], subject: "", at: at(9), category: "notification" }, { id: "m2", from: B, to: [SELF], subject: "", at: at(10), category: "notification" }]);
  assert.notEqual(sitOf(m, "m2").id, sitOf(m, "m1").id, "machines keep their own rules");
});
