/**
 * Matter reconciliation, first increment (2026-11-12): when does new mail update a Situation that already exists?
 * Every name, number and wording here is invented; the shapes come from the November offline replays.
 * Two behaviours are new and sit behind `reconcile` (default off): a bounce of the user's own message is put in front
 * of them, and mail that names the same explicit reference with the same outside organisation joins across threads.
 * The other cases pin what the engine already did, so the new code cannot loosen it: an automated invoice is never an
 * answer, a receipt settles only the decline it names, a standing obligation stays, and a replay changes nothing.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { explainAttention } from "../src/attention.ts";
import { referencesOf } from "../src/consequence.ts";
import { decide } from "../src/decisionApi.ts";
import { derive } from "../src/derive.ts";
import { processPending } from "../src/orchestrator.ts";
import { prepare } from "../src/shadow/intake.ts";
import type { ExtractOutput } from "../src/stubModel.ts";
import { handle } from "../src/api/handler.ts";
import { projectSituation } from "../src/clientProjection.ts";
import { cardDigest, journalEntryFor, rebuild, snapshotState, type DurableAction, type UserState } from "../src/state/durable.ts";
import { createSystem, marksOf, sync, type Sys } from "../src/system.ts";
import { ACC, IKER, SELF, SESSION } from "./fixture.ts";

type Mail = { from: string; subject: string; category: "human" | "sent" | "notification" | "signal_candidate"; at: number; to?: string[]; thread?: string; body?: string; reading?: Partial<ExtractOutput>; verdict?: "consequential" | "low_value" };
const silent = (): ExtractOutput => ({ asks: [], commitments: [], facts: [], answers: [], partyClaims: [] });
const stamp = (h: number) => `2026-10-01T${String(h).padStart(2, "0")}:00:00.000Z`;
const ask = (what: string): Partial<ExtractOutput> => ({ asks: [{ topics: [], what, dueStated: false }] });
const HIRE = "help@hirecar.example", HIRE_AGENT = "nora@hirecar.example", HIRE_ROBOT = "no-reply@hirecar.example", DAEMON = "mailer-daemon@mail.syncorp.example";
const PAYROLL = "receivables+a1b2@payroll.example", PAYROLL_2 = "receivables+c3d4@payroll.example", BILL = "billing-noreply@mail.acme.example";

/** Mail through the real intake, grouping and attention code, on a system built the way production builds it. */
function run(id: string, mail: Mail[], reconcile: boolean, aliases: string[] = []): { sys: Sys; ids: string[] } {
  const sys = createSystem({ now: "2026-10-01T09:00:00.000Z", session: SESSION, selfIdentity: SELF, accounts: [{ accountId: ACC.gmail, source: "gmail" }], reconcile });
  const self = sys.graph.add("Sam Rivera", "person", [SELF], "self", "seed");
  for (const alias of aliases) sys.graph.addIdentity(self.id, alias, "user_confirmed"); // an address the user confirmed as theirs
  sys.graph.add("Iker Soto", "person", [IKER], "my_team", "seed");
  const readings = new Map<string, Partial<ExtractOutput>>();
  sys.model.extract = (text) => ({ ...silent(), ...([...readings].find(([marker]) => text.includes(marker))?.[1] ?? {}) });
  const ids = mail.map((m, i) => {
    const objectId = `${id}-${i}`, marker = `ZXREC-${id}-${i}.`;
    sys.provider.put({ objectId, source: "gmail", accountId: ACC.gmail, containerId: m.thread ?? `th-${objectId}`, kind: "message", author: m.from, participants: [m.from, ...(m.to ?? [SELF])], title: m.subject, body: `${m.body ?? "Automated message."} ${marker}`, occurredAt: stamp(m.at) });
    const e = sys.provider.toEvent(objectId);
    prepare(sys, e, m.category);
    const r = sys.log.ingest(e);
    assert.equal(r.status, "accepted");
    if (r.status === "accepted" && m.verdict) sys.adjudications.set(r.event.id, m.verdict);
    if (m.reading) readings.set(marker, m.reading);
    return objectId;
  });
  sync(sys); processPending(sys);
  return { sys, ids };
}
const sitOf = (sys: Sys, objectId: string) => sys.store.get(sys.correlator.situationOf(sys.log.byObject(objectId)!.id)!);
const level = (sys: Sys, objectId: string) => explainAttention(sys, sitOf(sys, objectId));
const live = (sys: Sys) => sys.store.all(SESSION).filter((s) => s.state !== "merged").length;
const linked = (sys: Sys) => sys.store.all(SESSION).reduce((n, s) => n + sys.correlator.eventsOf(s.id).length, 0);
const QUESTION: Mail = { from: SELF, to: [HIRE], subject: "Question about my hire on 27 September", category: "sent", at: 7, thread: "t-q", body: "Could you send me the fuel policy?", reading: ask("Send the fuel policy") };
const bounceOf = (subject: string, extra: Partial<Mail> = {}): Mail => ({ from: DAEMON, subject, category: "notification", at: 8, thread: "t-q", verdict: "low_value", ...extra });
const BOUNCES = ["Undeliverable: Question about my hire on 27 September", "Delivery Status Notification (Failure)", "Mail delivery failed: returning message to sender", "Returned mail: see transcript for details", "Undelivered Mail Returned to Sender"];

test("R1 delivery failure: the bounce of the user's own message is put in front of them, in every common wording", () => {
  for (const [i, subject] of BOUNCES.entries()) {
    const off = run(`r1off${i}`, [QUESTION, bounceOf(subject)], false);
    assert.equal(level(off.sys, off.ids[0]!).reason, "WAITING_ON_OTHER", `switch off, "${subject}": still waiting for an answer that cannot come`);
    const on = run(`r1on${i}`, [QUESTION, bounceOf(subject)], true);
    assert.deepEqual(level(on.sys, on.ids[0]!), { level: "needs_you", reason: "DELIVERY_FAILED" }, subject);
    assert.equal(live(on.sys), 1, "the bounce stays with the message it is about");
  }
  // The user writes again: the bounce is older than their last word, so it is the other side's move again.
  const again = run("r1again", [QUESTION, bounceOf(BOUNCES[0]!), { ...QUESTION, at: 9, subject: "Re: Question about my hire on 27 September" }], true);
  assert.equal(level(again.sys, again.ids[0]!).reason, "WAITING_ON_OTHER");
  // The user's own word closes it.
  const done = run("r1done", [QUESTION, bounceOf(BOUNCES[0]!)], true);
  assert.ok(decide(done.sys, SESSION, { kind: "dismiss", situationId: sitOf(done.sys, done.ids[0]!).id }).ok);
  assert.notEqual(level(done.sys, done.ids[0]!).reason, "DELIVERY_FAILED");
});

test("R1b the bounce rule proves nothing without the user's own message, and never hides a stronger reason", () => {
  // Backscatter: a "bounce" in a thread where the user sent nothing. Same wording, same sender: not raised.
  const stray = run("r1stray", [{ from: HIRE_AGENT, subject: "Question about my hire on 27 September", category: "human", at: 7, thread: "t-x" }, bounceOf(BOUNCES[0]!, { thread: "t-x" })], true);
  assert.notEqual(level(stray.sys, stray.ids[1]!).reason, "DELIVERY_FAILED");
  // The same subject from a person is not a mail system's notice.
  const person = run("r1person", [QUESTION, { from: HIRE_AGENT, subject: BOUNCES[0]!, category: "human", at: 8, thread: "t-q" }], true);
  assert.notEqual(level(person.sys, person.ids[0]!).reason, "DELIVERY_FAILED");
  // Two recipients: one address bounces, the other person answers with a question. The question is what the card says.
  const both = run("r1both", [{ ...QUESTION, to: [HIRE, HIRE_AGENT] }, bounceOf(BOUNCES[0]!),
    { from: HIRE_AGENT, to: [SELF], subject: "Re: Question about my hire on 27 September", category: "human", at: 9, thread: "t-q", body: "Which booking is this about?", reading: ask("Say which booking") }], true);
  assert.deepEqual(level(both.sys, both.ids[0]!), { level: "needs_you", reason: "OPEN_ASK" });
});

test("R2 an automated invoice or receipt is never the answer to the user's open request", () => {
  for (const reconcile of [false, true]) {
    const invoice: Mail = { from: HIRE_ROBOT, subject: "Payment for invoice #2253397 on booking #BK48213", category: "notification", at: 8 };
    const sameThread = run(`r2a${reconcile}`, [QUESTION, { ...invoice, thread: "t-q" }], reconcile);
    const d = derive(sameThread.sys.correlator, sameThread.sys.items, sameThread.sys.graph, sitOf(sameThread.sys, sameThread.ids[0]!).id, marksOf(sameThread.sys));
    assert.equal(d.waitingOnOthers.length, 1, "still waiting on them");
    assert.equal(d.suggested.asks.length, 0, "nothing suggests it was answered");
    assert.notEqual(level(sameThread.sys, sameThread.ids[0]!).level, "quiet");
    const otherThread = run(`r2b${reconcile}`, [QUESTION, invoice], reconcile);
    assert.equal(level(otherThread.sys, otherThread.ids[0]!).reason, "WAITING_ON_OTHER");
  }
});

test("R3 a person's reply to the request is shown to the user, not absorbed", () => {
  for (const reconcile of [false, true]) {
    const { sys, ids } = run(`r3${reconcile}`, [QUESTION, { from: HIRE_AGENT, to: [SELF, HIRE], subject: "Re: Question about my hire on 27 September", category: "human", at: 8, thread: "t-q", body: "Could you tell us the booking number?", reading: ask("Give the booking number") }], reconcile);
    assert.equal(level(sys, ids[1]!).level, "needs_you");
  }
});

const FIRST: Mail = { from: SELF, to: [PAYROLL], subject: "Repayment plan for case 10000000001", category: "sent", at: 7, thread: "t-a", body: "Could you confirm the plan?", reading: ask("Confirm the plan") };
test("R4 the same explicit reference with the same outside organisation joins across threads; switch off keeps them apart", () => {
  const reply: Mail = { from: PAYROLL_2, subject: "RE: [CASE 10000000002] Re: [CASE 10000000001] Repayment plan", category: "human", at: 8, thread: "t-b", body: "We will check and come back to you." };
  assert.equal(live(run("r4off", [FIRST, reply], false).sys), 2, "switch off: unchanged");
  const on = run("r4on", [FIRST, reply], true);
  assert.equal(live(on.sys), 1);
  const link = on.sys.correlator.activeLinks(sitOf(on.sys, on.ids[1]!).id).find((l) => l.eventId === on.sys.log.byObject(on.ids[1]!)!.id)!;
  assert.equal(link.tier, "T2"); assert.deepEqual(link.basis.filter((b) => b.startsWith("shared_reference:")), ["shared_reference:case:10000000001"]);
  // The user said it does not belong: the split holds, and the thread does not come back through its reference.
  const sid = sitOf(on.sys, on.ids[0]!).id;
  on.sys.correlator.split(sid, on.sys.log.byObject(on.ids[1]!)!.id, "user", SESSION);
  assert.equal(live(on.sys), 2);
  assert.notEqual(sitOf(on.sys, on.ids[1]!).id, sid);
});

test("R5 what must never join: another reference, another organisation, shared mail providers, the user's own organisation, dates, short or bare numbers", () => {
  const cases: [string, Mail, Mail][] = [
    ["another case with the same organisation", FIRST, { from: PAYROLL_2, subject: "RE: [CASE 100000000000009] Access form", category: "human", at: 8, thread: "t-b" }],
    ["the same number at another organisation", FIRST, { from: "desk@othervendor.example", subject: "Your case 10000000001", category: "human", at: 8, thread: "t-c" }],
    ["a bare number with no reference word", FIRST, { from: PAYROLL_2, subject: "About 10000000001", category: "human", at: 8, thread: "t-e" }],
    ["short numbers on both sides", { ...FIRST, subject: "Order 12" }, { from: PAYROLL_2, subject: "Re: order 12", category: "human", at: 8, thread: "t-s" }],
    ["two people at a shared mail provider", { from: "alice@yahoo.com", subject: "Order 12345678 question", category: "human", at: 7, thread: "t-g1" }, { from: "bob@yahoo.com", subject: "About order 12345678", category: "human", at: 8, thread: "t-g2" }],
    ["two vendors, a colleague of the user in copy", { from: "a@vendorone.example", to: [SELF, IKER], subject: "Case 10000000001 update", category: "human", at: 7, thread: "t-v1" }, { from: "b@vendortwo.example", to: [SELF, IKER], subject: "Case 10000000001 update", category: "human", at: 8, thread: "t-v2" }],
    ["a date after a reference word", { from: "desk@travel.example", subject: "Booking 12/11/2026 for Smith", category: "human", at: 7, thread: "t-d1" }, { from: "desk@travel.example", subject: "Booking 12/11/2026 for Jones", category: "human", at: 8, thread: "t-d2" }],
    ["an ISO date after a reference word", { from: "desk@travel.example", subject: "Meeting request 2026-11-12", category: "human", at: 7, thread: "t-i1" }, { from: "other@travel.example", subject: "Meeting request 2026-11-12", category: "human", at: 8, thread: "t-i2" }],
  ];
  for (const [i, [what, a, b]] of cases.entries()) assert.equal(live(run(`r5${i}`, [a, b], true).sys), 2, what);
  assert.deepEqual(referencesOf("Order 12345678 2026"), ["order:12345678"], "a trailing number is not glued on");
  assert.deepEqual(referencesOf("Booking 12/11/2026, request 2026-11-12, order 12, invoice INV-20441, about 10000000001"), []);
  assert.deepEqual(referencesOf("RE: [CASE 10000000002] Re: [CASE 10000000001] plan, order AB-1234567"), ["case:10000000002", "case:10000000001", "order:ab-1234567"]);
});

test("R6 a receipt settles only the decline that names the same invoice; another invoice from the same sender does not", () => {
  for (const reconcile of [false, true]) {
    const decline: Mail = { from: BILL, subject: "Payment failed for invoice INV-20441", category: "notification", at: 7 };
    const same = run(`r6a${reconcile}`, [decline, { from: BILL, subject: "Payment received for invoice INV-20441", category: "notification", at: 8 }], reconcile);
    assert.notEqual(level(same.sys, same.ids[0]!).reason, "NOTICE_ACTION", "the named decline is no longer a plain open demand");
    const other = run(`r6b${reconcile}`, [decline, { from: BILL, subject: "Payment received for invoice INV-20442", category: "notification", at: 8 }], reconcile);
    assert.deepEqual(level(other.sys, other.ids[0]!), { level: "needs_you", reason: "NOTICE_ACTION" });
    const none = run(`r6c${reconcile}`, [decline, { from: BILL, subject: "Payment received. Thank you", category: "notification", at: 8 }], reconcile);
    assert.equal(level(none.sys, none.ids[0]!).level, "needs_you", "a receipt that names nothing closes nothing");
  }
});

test("R7 a consequential notice with no resolution stays in front of the user, weeks later, with or without the switch", () => {
  for (const reconcile of [false, true]) {
    const { sys, ids } = run(`r7${reconcile}`, [{ from: BILL, subject: "Your account is past due: payment required", category: "notification", at: 7 }], reconcile);
    assert.equal(level(sys, ids[0]!).level, "needs_you");
    sys.clock.advance(45 * 86_400_000);
    assert.equal(level(sys, ids[0]!).level, "needs_you", "45 days on");
  }
});

test("R8 replaying the same mail changes nothing: no second event, no second Situation, no new link, the same level", () => {
  const { sys, ids } = run("r8", [QUESTION, bounceOf(BOUNCES[0]!), FIRST, { from: PAYROLL_2, subject: "RE: [CASE 10000000001] Repayment plan", category: "human", at: 8, thread: "t-b" }], true);
  const snapshot = () => ({ events: linked(sys), sits: live(sys), links: sys.correlator.links.length, a: level(sys, ids[0]!), b: level(sys, ids[2]!) });
  const before = snapshot();
  for (const id of ids) assert.equal(sys.log.ingest(sys.provider.toEvent(id)).status, "duplicate");
  sync(sys); processPending(sys);
  assert.deepEqual(snapshot(), before);
});

test("R10 a bounce not classified yet still says the message did not arrive; anything else unread keeps the card 'not understood'", () => {
  const unjudged = (subject: string, extra: Partial<Mail> = {}): Mail => ({ ...bounceOf(subject, extra), verdict: undefined });
  for (const [i, subject] of BOUNCES.entries()) {
    const off = run(`r10off${i}`, [QUESTION, unjudged(subject)], false);
    assert.equal(level(off.sys, off.ids[0]!).reason, "NOT_UNDERSTOOD", `switch off, "${subject}": unchanged`);
    const on = run(`r10on${i}`, [QUESTION, unjudged(subject)], true);
    assert.deepEqual(level(on.sys, on.ids[0]!), { level: "needs_you", reason: "DELIVERY_FAILED" }, subject);
    assert.equal(live(on.sys), 1);
  }
  // Another message in the matter could not be read either: the bounce does not speak for it.
  const other = run("r10other", [QUESTION, unjudged(BOUNCES[0]!), { from: HIRE_ROBOT, subject: "Your hire: important update", category: "notification", at: 9, thread: "t-q" }], true);
  assert.deepEqual(level(other.sys, other.ids[0]!), { level: "not_fully_understood", reason: "NOT_UNDERSTOOD" });
  // Backscatter, unjudged: nothing of the user's was bounced, so nothing is proven.
  const stray = run("r10stray", [{ from: HIRE_AGENT, subject: "Question about my hire on 27 September", category: "human", at: 7, thread: "t-x" }, unjudged(BOUNCES[0]!, { thread: "t-x" })], true);
  assert.deepEqual(level(stray.sys, stray.ids[1]!), { level: "not_fully_understood", reason: "NOT_UNDERSTOOD" });
  // The user wrote again after it: the ordinary rule for an unread message applies.
  const again = run("r10again", [QUESTION, unjudged(BOUNCES[0]!), { ...QUESTION, at: 9, subject: "Re: Question about my hire on 27 September" }], true);
  assert.equal(level(again.sys, again.ids[0]!).reason, "NOT_UNDERSTOOD");
});

/** Later mail into a system `run` built, through the same intake (the overnight audit's cases need a decision in between). */
function addMail(sys: Sys, id: string, mail: Mail[]): string[] {
  const ids = mail.map((m, i) => {
    const objectId = `${id}-late${i}`;
    sys.provider.put({ objectId, source: "gmail", accountId: ACC.gmail, containerId: m.thread ?? `th-${objectId}`, kind: "message", author: m.from, participants: [m.from, ...(m.to ?? [SELF])], title: m.subject, body: `${m.body ?? "Automated message."} ZXREC-${objectId}.`, occurredAt: stamp(m.at) });
    const e = sys.provider.toEvent(objectId);
    prepare(sys, e, m.category);
    const r = sys.log.ingest(e);
    assert.equal(r.status, "accepted");
    if (r.status === "accepted" && m.verdict) sys.adjudications.set(r.event.id, m.verdict);
    return objectId;
  });
  sync(sys); processPending(sys);
  return ids;
}

test("R11 'I've dealt with it' on a bounce holds when routine mail arrives later; a new bounce is raised again", () => {
  const routine: Mail = { from: HIRE_ROBOT, subject: "Your hire: invoice available", category: "notification", at: 9, thread: "t-q", verdict: "low_value" };
  for (const reconcile of [false, true]) {
    const { sys, ids } = run(`r11${reconcile}`, [QUESTION, bounceOf(BOUNCES[0]!)], reconcile);
    assert.ok(decide(sys, SESSION, { kind: "dismiss", situationId: sitOf(sys, ids[0]!).id }).ok);
    addMail(sys, `r11${reconcile}`, [routine]);
    // The same level the switch-off engine gives: the request itself is still the other side's (WAITING_ON_OTHER).
    assert.deepEqual(level(sys, ids[0]!), { level: "watching", reason: "WAITING_ON_OTHER" }, `switch ${reconcile ? "on" : "off"}`);
  }
  // New evidence is judged afresh: a second bounce after the user's word is put in front of them again.
  const { sys, ids } = run("r11new", [QUESTION, bounceOf(BOUNCES[0]!)], true);
  assert.ok(decide(sys, SESSION, { kind: "dismiss", situationId: sitOf(sys, ids[0]!).id }).ok);
  addMail(sys, "r11new", [bounceOf(BOUNCES[1]!, { at: 9 })]);
  assert.deepEqual(level(sys, ids[0]!), { level: "needs_you", reason: "DELIVERY_FAILED" });
});

test("R12 the switch adds no grouping work for mail that names no reference, and only joins on a shared one", () => {
  const plain = (i: number): Mail => ({ from: `desk${i}@vendor${i}.example`, subject: `Plans for the spring visit ${i}`, category: "human", at: 7, thread: `t-p${i}` });
  const work = (reconcile: boolean) => {
    const { sys } = run(`r12${reconcile}`, Array.from({ length: 12 }, (_, i) => plain(i)), reconcile);
    let calls = 0, counting = false;
    const isSelf = sys.graph.isSelf.bind(sys.graph);
    sys.graph.isSelf = (identity: string) => { if (counting) calls++; return isSelf(identity); };
    const correlate = sys.correlator.correlate.bind(sys.correlator);
    sys.correlator.correlate = (e, s) => { counting = true; try { return correlate(e, s); } finally { counting = false; } };
    addMail(sys, `r12${reconcile}`, [plain(99), { ...FIRST, subject: "Repayment plan", thread: "t-z" }]);
    return { calls, sits: live(sys) };
  };
  const off = work(false), on = work(true);
  assert.equal(on.sits, off.sits);
  assert.equal(on.calls, off.calls, "the organisation of every message is not worked out when no reference could join");
  // The reference rule itself is unchanged by the saving (R4, R5 pin both directions).
  assert.equal(live(run("r12join", [FIRST, { from: PAYROLL_2, subject: "RE: [CASE 10000000001] Repayment plan", category: "human", at: 8, thread: "t-b" }], true).sys), 1);
});

test("R9 the switch is off unless set, and the three ways production builds a system pass it through unchanged", () => {
  const base = { now: "2026-10-01T09:00:00.000Z", session: SESSION, selfIdentity: SELF, accounts: [{ accountId: ACC.gmail, source: "gmail" as const }] };
  const off = createSystem(base), on = createSystem({ ...base, reconcile: true });
  assert.equal(off.reconcile, false); assert.equal(off.correlator.referenceLinks, false);
  assert.equal(on.reconcile, true); assert.equal(on.correlator.referenceLinks, true);
  // The durable rebuild (the page read and the ingest both go through it) carries the same setting.
  const { state } = snapshotState(off, [{ accountId: ACC.gmail, email: SELF }]);
  assert.equal(rebuild(state, { now: base.now }).sys.reconcile, false);
  assert.equal(rebuild(state, { now: base.now, reconcile: true }).sys.correlator.referenceLinks, true);
});

/* ── Final safety review (2026-11-12): the user's word on a bounce must survive the way production really works. The
   live system is rebuilt from stored mail plus the journal of the user's taps on every page read, so a decision that
   only held in memory would silently come back. These cases go through snapshot → journal entry → rebuild. ── */
function stored(id: string, mail: Mail[], pool: string[]) {
  let i = 0;
  const { sys } = run(id, mail, true);
  return snapshotState(sys, [{ accountId: ACC.gmail, email: SELF }], [], () => (pool[i++] ??= randomUUID())).state;
}
const NOW = "2026-10-01T12:00:00.000Z";
const cardOf = (r: ReturnType<typeof rebuild>, state: UserState) => {
  const sit = r.sys.store.get(r.sys.correlator.situationOf(r.ids.toMemory.get(state.events[0]!.id)!)!);
  return { sit, at: explainAttention(r.sys, sit) };
};

test("R13 a dismissed bounce stays dismissed through a rebuild from stored state; routine mail does not reopen it, a new bounce and a real question do", () => {
  const pool: string[] = [];
  const base = stored("r13", [QUESTION, bounceOf(BOUNCES[0]!)], pool);
  // The user taps "I've dealt with it" on the rebuilt system; the journal keeps what the web binding would keep.
  const first = rebuild(base, { now: NOW, reconcile: true });
  const before = cardOf(first, base);
  assert.deepEqual(before.at, { level: "needs_you", reason: "DELIVERY_FAILED" }, "the rebuilt system raises the bounce");
  const card = projectSituation(first.sys, SESSION, before.sit.id)!;
  const digest = cardDigest(first.sys, before.sit.id);
  assert.equal(handle(first.sys, SESSION, "POST", `/api/vnext/situations/${before.sit.id}/decision`, { action: "acknowledge", version: card.version }).status, 200);
  const tap: DurableAction = { id: randomUUID(), seq: 9_001, ...journalEntryFor(first.sys, first.ids, first.maxSeq, before.sit.id, "decision", { action: "acknowledge" }, card.version, digest)! };
  const again = (state: UserState, reconcile = true) => { const r = rebuild({ ...state, actions: [tap] }, { now: NOW, reconcile }); return { ...cardOf(r, state), report: r.report }; };

  // 1. Nothing new: the tap is re-applied and the bounce is not raised. A second rebuild reads the same.
  const same = again(base);
  assert.deepEqual([same.report.applied, same.report.skipped], [1, []]);
  assert.notEqual(same.at.reason, "DELIVERY_FAILED");
  assert.deepEqual(again(base).at, same.at, "deterministic");

  // 2. Routine mail after the tap: still not raised, and exactly what the engine says without the bounce rule.
  const routine: Mail = { from: HIRE_ROBOT, subject: "Your hire: invoice available", category: "notification", at: 9, thread: "t-q", verdict: "low_value" };
  const quiet = again(stored("r13", [QUESTION, bounceOf(BOUNCES[0]!), routine], pool));
  assert.deepEqual(quiet.report.skipped, []);
  assert.deepEqual(quiet.at, { level: "watching", reason: "WAITING_ON_OTHER" });

  // 3. A genuinely new delivery failure after the tap is put in front of the user again.
  const fresh = again(stored("r13", [QUESTION, bounceOf(BOUNCES[0]!), bounceOf(BOUNCES[1]!, { at: 9 })], pool));
  assert.deepEqual(fresh.at, { level: "needs_you", reason: "DELIVERY_FAILED" });

  // 4. A person's question after the tap: the stronger reason shows, identical with the switch on and off for that mail.
  const reply: Mail = { from: HIRE_AGENT, subject: "Re: Question about my hire on 27 September", category: "human", at: 9, thread: "t-q", body: "Which booking is this about?", reading: ask("Say which booking this is about") };
  const asked = again(stored("r13", [QUESTION, bounceOf(BOUNCES[0]!), reply], pool));
  assert.equal(asked.at.level, "needs_you");
  assert.notEqual(asked.at.reason, "DELIVERY_FAILED", "the person's question is the reason shown, not the old bounce");

  // 5. Switch turned off afterwards (rollback): the card no longer reads as it did when the user tapped, so the tap is
  // reported as skipped, never forced onto a card the user was not shown; nothing is hidden.
  const off = again(base, false);
  assert.deepEqual(off.report.skipped.map((s) => s.reasons), [["CARD_CHANGED"]]);
  assert.deepEqual(off.at, { level: "watching", reason: "WAITING_ON_OTHER" });
});

/* ── Final safety review (2026-11-12): two ways the reference join could tie unrelated mail together. Both tests were
   written first and failed on the code as it stood; when in doubt the rule is "do not join". ── */
test("R14 the user's own addresses and their organisations are never the 'same outside organisation' that joins two senders", () => {
  const ALIAS = "sam@sidebiz.example", TEAM = "accounts@syncorp.example", OFFICE = "office@sidebiz.example";
  const one = (to: string[]): Mail => ({ from: "a@vendorone.example", to, subject: "Case 10000000001 update", category: "human", at: 7, thread: "t-o1" });
  const two = (to: string[]): Mail => ({ from: "b@vendortwo.example", to, subject: "Case 10000000001 update", category: "human", at: 8, thread: "t-o2" });
  // A shared mailbox at the user's own company, the user's address not on the message.
  assert.equal(live(run("r14team", [one([TEAM]), two([TEAM])], true).sys), 2, "a team address at the user's organisation");
  // A second address the user confirmed, at another domain: that domain is the user's too, not a third party.
  assert.equal(live(run("r14alias", [one([ALIAS]), two([ALIAS])], true, [ALIAS]).sys), 2, "mail to the user's confirmed alias");
  assert.equal(live(run("r14office", [one([SELF, OFFICE]), two([SELF, OFFICE])], true, [ALIAS]).sys), 2, "a colleague at the alias's organisation in copy");
  // Mail the user sent from the alias to two different companies about the same number.
  const sent = (to: string, thread: string, at: number): Mail => ({ from: ALIAS, to: [to], subject: "Case 10000000001 update", category: "sent", at, thread });
  assert.equal(live(run("r14sent", [sent("a@vendorone.example", "t-s1", 7), sent("b@vendortwo.example", "t-s2", 8)], true, [ALIAS]).sys), 2, "sent from the alias to two companies");
  // Still joined: one outside organisation, the same case, reached through the alias on one thread and the main address on the other.
  const joined = run("r14same", [{ ...one([ALIAS]), from: PAYROLL }, { ...two([SELF]), from: PAYROLL_2 }], true, [ALIAS]);
  assert.equal(live(joined.sys), 1, "the true join survives the fix");
});

test("R15 a calendar date written as one number is not a reference: 'request 20261112' joins nothing", () => {
  const pair = (subject: string): [Mail, Mail] => [
    { from: "desk@travel.example", subject: `${subject} for Smith`, category: "human", at: 7, thread: "t-n1" },
    { from: "other@travel.example", subject: `${subject} for Jones`, category: "human", at: 8, thread: "t-n2" }];
  for (const [i, subject] of ["Meeting request 20261112", "Booking 12112026", "Reservation 11122026", "Order 19991231"].entries())
    assert.equal(live(run(`r15${i}`, pair(subject), true).sys), 2, subject);
  assert.deepEqual(referencesOf("request 20261112, booking 12112026, reservation #11122026, order no. 20240229"), []);
  // Not dates, so still references: no such month or day, a longer number, a number carrying the sender's letter prefix.
  assert.deepEqual(referencesOf("order 12345678, case 20261340, ticket 20230229, case 10000000001, invoice INV-20261112"), ["order:12345678", "case:20261340", "ticket:20230229", "case:10000000001", "invoice:inv-20261112"]);
  assert.equal(live(run("r15real", pair("Order 12345678"), true).sys), 1, "a real order number with the same organisation still joins");
});
