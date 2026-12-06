/**
 * Tests 66-71 (Phase 2.5 close-out). 66-69: the ask-omission guard, so that a model that omits an ask cannot
 * make a Situation quiet; 70-71: user regrouping (merge, unmerge) is "new activity" for a dismissed Situation,
 * found by the fourth independent review. Synthetic data only.
 */
import { projectSituation } from "../src/clientProjection.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../src/decisionApi.ts";
import { runTurn, wake } from "../src/orchestrator.ts";
import { candidateAsk } from "../src/preAnalysis.ts";
import { canvas, situationView } from "../src/projection.ts";
import { durableSnapshot, sync } from "../src/system.ts";
import { HOUR } from "../src/util.ts";
import type { ExtractOutput } from "../src/stubModel.ts";
import { arrive, build, IKER, MARTA, OBJECTS, SELF, SESSION, UNRELATED } from "./fixture.ts";

const mail = (id: string, author: string, body: string, at: string, title = "Re: Data residency question REQ-4471") =>
  ({ ...OBJECTS.m1!, objectId: id, author, participants: [author, author === SELF ? MARTA : SELF], title, body, occurredAt: at });
/** A model that returns nothing at all: the omission case. */
const silent = (): ExtractOutput => ({ asks: [], commitments: [], facts: [], answers: [], partyClaims: [] });
const sitOf = (sys: ReturnType<typeof build>, objectId: string) => sys.store.get(sys.correlator.situationOf(sys.log.byObject(objectId)!.id)!);

test("66 a direct question the model omits does not make the Situation quiet", () => {
  const sys = build();
  sys.model.extract = silent;
  arrive(sys, [mail("q1", MARTA, "Sam, which region will the archive live in? Reference ZXCANARY31.", "2026-10-01T08:00:00.000Z")]);
  const sit = sitOf(sys, "q1");
  assert.deepEqual([sit.state, sit.stateCause, sit.understanding], ["needs_user", "POSSIBLE_ASK", "full"], "understood, but not quiet");
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU");
  const view = situationView(sys, SESSION, sit.id)!;
  assert.equal(view.possibleAsks.length, 1);
  assert.deepEqual(view.possibleAsks[0]!.indicators, ["direct_question", "user_addressed"]);
  assert.equal(view.proposal, undefined, "nothing is drafted: there is no ask to answer");
  const run = sys.turns[0]!.capabilities.find((c) => c.capabilityId === "comm.understand")!;
  assert.equal(run.outcome, "ok:possible_ask");
  assert.deepEqual(run.indicators, ["direct_question", "user_addressed"]);
  assert.doesNotMatch(JSON.stringify(durableSnapshot(sys)), /ZXCANARY|region|archive/, "indicator codes only, never words from the message");
  // Non-event turns do not make it quiet either.
  for (const t of ["timer:retry", "policy:stable"]) runTurn(sys, sit.id, t);
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU");

  // Way out 1: the user replies to that person. Deterministic evidence settles it.
  const a = build(); a.model.extract = silent;
  arrive(a, [mail("q1", MARTA, "Sam, which region will the archive live in? Reference ZXCANARY31.", "2026-10-01T08:00:00.000Z")]);
  arrive(a, [mail("r1", SELF, "Frankfurt. Reference ZXCANARY32.", "2026-10-01T08:30:00.000Z")]);
  const settled = sitOf(a, "q1");
  assert.deepEqual([settled.state, settled.resolution], ["resolved", "by_user_action"]);
  assert.equal(canvas(a, SESSION).status, "CLEAR");

  // Way out 2: the user says nothing is needed for this message.
  const b = build(); b.model.extract = silent;
  arrive(b, [mail("q1", MARTA, "Sam, which region will the archive live in? Reference ZXCANARY31.", "2026-10-01T08:00:00.000Z")]);
  const bs = sitOf(b, "q1");
  const item = situationView(b, SESSION, bs.id)!.possibleAsks[0]!;
  assert.deepEqual((decide(b, SESSION, { kind: "still_open", situationId: bs.id, itemId: item.id }) as { reasons: string[] }).reasons, ["ITEM"], "already open: nothing to reopen");
  assert.ok(decide(b, SESSION, { kind: "confirm_resolved", situationId: bs.id, itemId: item.id }).ok);
  assert.equal(situationView(b, SESSION, bs.id)!.possibleAsks[0]!.status, "confirmed_no_action");
  assert.equal(canvas(b, SESSION).status, "CLEAR");

  // Way out 3: dismiss. A later unrelated message does not resurrect the settled possible ask.
  const c = build(); c.model.extract = silent;
  arrive(c, [mail("q1", MARTA, "Sam, which region will the archive live in? Reference ZXCANARY31.", "2026-10-01T08:00:00.000Z")]);
  const cs = sitOf(c, "q1");
  assert.ok(decide(c, SESSION, { kind: "dismiss", situationId: cs.id }).ok);
  assert.equal(canvas(c, SESSION).status, "CLEAR");
  arrive(c, [mail("n1", MARTA, "Have a good evening. Reference ZXCANARY33.", "2026-10-01T09:00:00.000Z")]);
  assert.equal(canvas(c, SESSION).status, "CLEAR", "the new message carries no indicator and the old one was settled by the user");
  // But a new message WITH indicators is judged on its own.
  arrive(c, [mail("n2", MARTA, "Please send the signed form by Friday. Reference ZXCANARY34.", "2026-10-01T09:10:00.000Z")]);
  assert.equal(canvas(c, SESSION).status, "NEEDS_YOU");
  assert.deepEqual(situationView(c, SESSION, cs.id)!.possibleAsks.at(-1)!.indicators, ["explicit_request", "deadline"]);
});

test("67 an explicit deadline the model omits keeps the Situation in front of the user", () => {
  const sys = build();
  sys.model.extract = silent;
  arrive(sys, [mail("d1", MARTA, "We need the signed addendum back before Friday. Reference ZXCANARY35.", "2026-10-01T08:00:00.000Z")]);
  const sit = sitOf(sys, "d1");
  assert.deepEqual([sit.state, sit.stateCause], ["needs_user", "POSSIBLE_ASK"]);
  assert.equal(sit.assessment.urgency, "medium", "unconfirmed: never low, never high");
  assert.ok(situationView(sys, SESSION, sit.id)!.possibleAsks[0]!.indicators.includes("deadline"));
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU");
  // The model engaging with the message (an ask, however worded) is what satisfies the guard, not more facts.
  const b = build();
  b.model.extract = () => ({ ...silent(), facts: [{ topic: "timeline", text: "Addendum due this week" }] });
  arrive(b, [mail("d1", MARTA, "We need the signed addendum back before Friday. Reference ZXCANARY35.", "2026-10-01T08:00:00.000Z")]);
  assert.equal(sitOf(b, "d1").stateCause, "POSSIBLE_ASK", "a fact is not an ask");
  const c = build();
  c.model.extract = () => ({ ...silent(), asks: [{ topics: ["timeline"], what: "Return the signed addendum", dueStated: true }] });
  arrive(c, [mail("d1", MARTA, "We need the signed addendum back before Friday. Reference ZXCANARY35.", "2026-10-01T08:00:00.000Z")]);
  const cs = sitOf(c, "d1");
  assert.equal(cs.stateCause, "DECISION_NEEDED");
  assert.equal(situationView(c, SESSION, cs.id)!.possibleAsks.length, 0, "the model named the ask: no possible ask beside it");
});

test("68 model timeout with a candidate ask: the candidate is recorded and the Situation is not quiet at any step", () => {
  const sys = build();
  sys.model.failNext = "timeout";
  arrive(sys, [mail("t1", MARTA, "Could you approve the vendor contract today? Reference ZXCANARY36.", "2026-10-01T08:00:00.000Z")]);
  const sit = sitOf(sys, "t1");
  assert.deepEqual([sit.state, sit.stateCause, sit.understanding], ["needs_user", "NOT_FULLY_UNDERSTOOD", "partial"]);
  const run = sys.turns[0]!.capabilities.find((c) => c.capabilityId === "comm.understand")!;
  assert.equal(run.outcome, "cannot_decide:timeout");
  assert.deepEqual(run.indicators, ["direct_question", "explicit_request", "approval_request"], "the candidate was computed before the model and survives its failure");
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU");
  // The model comes back silent on retry: the guard takes over from "not understood".
  sys.model.extract = silent;
  runTurn(sys, sit.id, "timer:retry");
  const after = sys.store.get(sit.id);
  assert.deepEqual([after.state, after.stateCause, after.understanding], ["needs_user", "POSSIBLE_ASK", "full"]);
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU");
  // Budget exhaustion is the same story: the candidate is on the record, the canvas is not CLEAR.
  const b = build();
  b.model.budget.maxCalls = 0;
  arrive(b, [mail("t2", MARTA, "Could you approve the vendor contract today? Reference ZXCANARY37.", "2026-10-01T08:00:00.000Z")]);
  const brun = b.turns[0]!.capabilities.find((c) => c.capabilityId === "comm.understand")!;
  assert.equal(brun.outcome, "cannot_decide:budget_exceeded");
  assert.ok(brun.indicators!.length > 0);
  assert.equal(canvas(b, SESSION).status, "NEEDS_YOU");
});

test("69 a genuine FYI with no indicator may stay quiet, and the guard ignores messages that cannot owe the user anything", () => {
  const sys = build();
  sys.model.extract = silent;
  arrive(sys, [mail("f1", MARTA, "Hi Sam, just letting you know the review went well and the team was happy. Reference ZXCANARY38.", "2026-10-01T08:00:00.000Z")]);
  const sit = sitOf(sys, "f1");
  assert.deepEqual([sit.state, sit.stateCause], ["watching", "NOTHING_OWED"], "a salutation alone is not being addressed");
  assert.equal(situationView(sys, SESSION, sit.id)!.possibleAsks.length, 0);
  assert.equal(canvas(sys, SESSION).status, "CLEAR");
  assert.equal(sys.turns[0]!.capabilities.find((c) => c.capabilityId === "comm.understand")!.indicators, undefined);

  // The user's own message, a file, a calendar entry and an automated sender never produce a possible ask.
  const b = build(); b.model.extract = silent;
  const bot = "noreply@caldera-bank.example";
  b.graph.add("Caldera notifications", "org", [bot], "automated", "seed");
  arrive(b, [
    mail("s1", SELF, "Marta, could you confirm by Friday? Reference ZXCANARY39.", "2026-10-01T08:00:00.000Z"),
    { ...mail("b1", bot, "Please approve your statement by Friday. Reference ZXCANARY40.", "2026-10-01T08:05:00.000Z", "Your monthly statement digest"), containerId: "th-bot" },
    OBJECTS.f1!, OBJECTS.k1!,
  ]);
  assert.equal(b.items.all().filter((i) => i.kind === "possible_ask").length, 0);
  assert.notEqual(canvas(b, SESSION).status, "NEEDS_YOU");

  // The pre-analysis itself, on text: broad on requests, deliberately blind to bare verbs.
  const ind = (text: string, selfName?: string) => candidateAsk({ text, selfNames: selfName ? [selfName] : [], priorOpenAsk: false });
  assert.deepEqual(ind("Thanks, we already found the migration date in the portal, no need to reply."), []);
  assert.deepEqual(ind("I can confirm the invoice was paid."), []);
  assert.deepEqual(ind("Hi Sam, see attached.", "Sam"), []);
  assert.deepEqual(ind("Hi Sam, Sam should decide on this.", "Sam"), ["user_addressed"]);
  assert.deepEqual(ind("Samantha will join.", "Sam"), ["commitment_language"], "a name inside another word is not the user (the sentence is still a third party's commitment)");
  assert.deepEqual(ind("Did you see “which region is in use?”"), ["direct_question", "explicit_request"], "curly quotes close a question too");
  assert.deepEqual(ind("Can you send me the deck? It is urgent."), ["direct_question", "explicit_request", "deadline"]);
  assert.deepEqual(ind("PERSON_7 will send the figures on Monday."), ["commitment_language"]);
  assert.deepEqual(ind("Need your sign-off on the budget."), ["explicit_request", "approval_request"]);
  assert.deepEqual(candidateAsk({ text: "Any update?", priorOpenAsk: true }), ["direct_question", "explicit_request", "previous_unresolved_ask"]);
  // Fifth review: soft asks a human reads at once, and a question mark before a closing quote.
  for (const t of ["Looking forward to hearing from you on the budget.", "I'd appreciate an update on the archive migration.", "We still don't have the signed addendum.", "Awaiting the signed copy.", "Thoughts on the attached would be welcome.", "Any news on the migration date"]) assert.ok(ind(t).includes("explicit_request"), t);
  assert.deepEqual(ind('She asked "Which region is in use?"'), ["direct_question"]);
  assert.deepEqual(ind("You will send the signed form to legal."), ["explicit_request"], '"you will" is a request of the user, not the sender\'s commitment');
});

test("70 merging an open ask into a dismissed Situation reopens it: the dismissal cannot speak for new evidence", () => {
  const sys = build();
  arrive(sys, [mail("a1", MARTA, "Just letting you know the review went well. Reference ZXCANARY41.", "2026-10-01T08:00:00.000Z")]);
  const sit = sitOf(sys, "a1");
  assert.ok(decide(sys, SESSION, { kind: "dismiss", situationId: sit.id }).ok);
  assert.equal(canvas(sys, SESSION).status, "CLEAR");
  arrive(sys, [UNRELATED]);
  const other = sitOf(sys, "u1");
  assert.equal(other.state, "needs_user");
  assert.ok(decide(sys, SESSION, { kind: "merge", situationId: sit.id, otherSituationId: other.id }).ok);
  const after = sys.store.get(sit.id);
  assert.equal(sys.store.get(other.id).state, "merged");
  assert.equal(situationView(sys, SESSION, sit.id)!.asks.filter((a) => a.status === "open").length, 1, "the open ask now lives in the survivor");
  assert.notEqual(after.resolution, "dismissed");
  // Recovery 2026-11-05: the merged ask is from a first contact (vendor@northpeak.example, never written to): it needs
  // the user's judgment and is not drafted, hence FIRST_CONTACT rather than DECISION_NEEDED. Still in front of the user.
  assert.deepEqual([after.state, after.stateCause], ["needs_user", "FIRST_CONTACT"]);
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU");
});

test("71 unmerging a Situation that was dismissed before the merge does not park it in flight or hide the survivor's ask", () => {
  const sys = build();
  arrive(sys, [UNRELATED]);
  const x = sitOf(sys, "u1");
  arrive(sys, [mail("a1", MARTA, "Just letting you know the review went well. Reference ZXCANARY42.", "2026-10-01T08:00:00.000Z")]);
  const y = sitOf(sys, "a1");
  assert.ok(decide(sys, SESSION, { kind: "dismiss", situationId: y.id }).ok);
  const m = decide(sys, SESSION, { kind: "merge", situationId: x.id, otherSituationId: y.id }) as { detail: Record<string, unknown> };
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU");
  assert.ok(decide(sys, SESSION, { kind: "unmerge", situationId: x.id, mergeId: String(m.detail.mergeId) }).ok);
  const yAfter = sys.store.get(y.id);
  assert.notEqual(yAfter.state, "forming", "unmerge re-decides the state");
  assert.deepEqual([yAfter.state, yAfter.stateCause], ["watching", "NOTHING_OWED"], "an FYI, judged afresh, is awareness");
  assert.equal(canvas(sys, SESSION).inFlight, 0);
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU", "the survivor's open ask is visible again");
});

test("72 a possible ask is settled only by the user's own message to the asker, and the other party's promise does not excuse an omitted ask", () => {
  const Q = "Sam, could you approve the budget before Friday? Reference ZXCANARY50.";
  const withTo = (id: string, author: string, body: string, at: string, participants: string[]) => ({ ...mail(id, author, body, at), participants });
  // (a) The model records only the other party's commitment ("I will send the deck"). The user still owes an answer.
  const a = build();
  a.model.extract = (_text, tokens) => ({ ...silent(), commitments: [{ ownerToken: tokens[0]!, topics: ["timeline"], what: "Send the deck" }] });
  arrive(a, [mail("cc1", MARTA, `${Q} I will send the deck on Monday.`, "2026-10-01T08:00:00.000Z")]);
  const as = sitOf(a, "cc1");
  assert.equal(situationView(a, SESSION, as.id)!.commitments[0]!.owner, "Marta Vidal");
  assert.deepEqual([as.state, as.stateCause], ["needs_user", "POSSIBLE_ASK"]);
  assert.equal(canvas(a, SESSION).status, "NEEDS_YOU");
  // But commitment language alone, with the other party's commitment recorded, is what that indicator protects: quiet is allowed.
  const a2 = build();
  a2.model.extract = (_text, tokens) => ({ ...silent(), commitments: [{ ownerToken: tokens[0]!, topics: ["timeline"], what: "Send the deck" }] });
  arrive(a2, [mail("cc2", MARTA, "I will send the deck on Monday. Reference ZXCANARY52.", "2026-10-01T08:00:00.000Z")]);
  assert.deepEqual([sitOf(a2, "cc2").state, sitOf(a2, "cc2").stateCause], ["watching", "NOTHING_OWED"]);
  assert.equal(situationView(a2, SESSION, sitOf(a2, "cc2").id)!.possibleAsks.length, 0);

  // (b) A calendar invite the user creates with the asker on it is not a reply.
  const b = build(); b.model.extract = silent;
  arrive(b, [mail("q1", MARTA, Q, "2026-10-01T08:00:00.000Z")]);
  const bs = sitOf(b, "q1");
  arrive(b, [{ ...OBJECTS.k1!, objectId: "k9", occurredAt: "2026-10-01T08:20:00.000Z", participants: [SELF, MARTA] }]);
  assert.equal(b.correlator.situationOf(b.log.byObject("k9")!.id), bs.id, "the invite joined the Situation");
  assert.deepEqual([b.store.get(bs.id).state, b.store.get(bs.id).stateCause], ["needs_user", "POSSIBLE_ASK"]);
  assert.equal(canvas(b, SESSION).status, "NEEDS_YOU");

  // (c) Mail to a colleague of the asker, asker not on it, is not a reply to the asker.
  const c = build(); c.model.extract = silent;
  const BOB = "bob@caldera-bank.example";
  c.graph.add("Bob Ortega", "person", [BOB], "customer", "seed", c.graph.parties.get(c.graph.resolve(MARTA).orgId!)!.id);
  arrive(c, [mail("q1", MARTA, Q, "2026-10-01T08:00:00.000Z")]);
  const cs = sitOf(c, "q1");
  arrive(c, [withTo("r9", SELF, "Bob, see you at the conference. Reference ZXCANARY51.", "2026-10-01T08:30:00.000Z", [SELF, BOB])]);
  assert.equal(c.store.get(cs.id).stateCause, "POSSIBLE_ASK");
  assert.equal(canvas(c, SESSION).status, "NEEDS_YOU");
  // The asker herself on the user's reply, even with a colleague copied: settled.
  arrive(c, [withTo("r10", SELF, "Marta, approved. Reference ZXCANARY53.", "2026-10-01T08:40:00.000Z", [SELF, MARTA, BOB])]);
  assert.deepEqual([c.store.get(cs.id).state, c.store.get(cs.id).resolution], ["resolved", "by_user_action"]);

  // (d) A file the user shares with the asker is not a reply either.
  const d = build(); d.model.extract = silent;
  arrive(d, [mail("q1", MARTA, Q, "2026-10-01T08:00:00.000Z")]);
  const ds = sitOf(d, "q1");
  arrive(d, [{ ...OBJECTS.f1!, objectId: "f9", author: SELF, participants: [SELF, MARTA], title: "Budget REQ-4471", occurredAt: "2026-10-01T08:20:00.000Z" }]);
  if (d.correlator.situationOf(d.log.byObject("f9")!.id) === ds.id) assert.equal(d.store.get(ds.id).stateCause, "POSSIBLE_ASK");
  assert.equal(canvas(d, SESSION).status, "NEEDS_YOU");
});

test("73 fifth review: 'you will' is a request of the user; an answer must reach the asker herself; a deferral is kept through an FYI and shown when it elapses", () => {
  const withTo = (id: string, author: string, body: string, at: string, participants: string[]) => ({ ...mail(id, author, body, at), participants });
  const BOB = "bob@caldera-bank.example";
  const addBob = (s: ReturnType<typeof build>) => s.graph.add("Bob Ortega", "person", [BOB], "customer", "seed", s.graph.parties.get(s.graph.resolve(MARTA).orgId!)!.id);

  // (a) "You will send the signed form": the model puts the commitment on the sender. The user was told what THEY will do.
  const a = build();
  a.model.extract = (_text, tokens) => ({ ...silent(), commitments: [{ ownerToken: tokens[0]!, topics: ["timeline"], what: "Send the signed form" }] });
  arrive(a, [mail("yw1", MARTA, "You will send the signed form to legal. Reference ZXCANARY71.", "2026-10-01T08:00:00.000Z")]);
  const as = sitOf(a, "yw1");
  assert.deepEqual(a.turns[0]!.capabilities.find((c) => c.capabilityId === "comm.understand")!.indicators, ["explicit_request"]);
  assert.deepEqual([as.state, as.stateCause], ["needs_user", "POSSIBLE_ASK"]);
  assert.equal(canvas(a, SESSION).status, "NEEDS_YOU");

  // (b) A real ask the model named: the user's mail to the asker's colleague does not answer the asker.
  const b = build(); addBob(b);
  arrive(b, [mail("q1", MARTA, "Sam, where is the data stored? Reference ZXCANARY77.", "2026-10-01T08:00:00.000Z")]);
  const bs = sitOf(b, "q1");
  assert.equal(situationView(b, SESSION, bs.id)!.asks[0]!.status, "open");
  arrive(b, [withTo("r9", SELF, "Bob, FYI we use Frankfurt for everything. Reference ZXCANARY78.", "2026-10-01T08:30:00.000Z", [SELF, BOB])]);
  assert.equal(situationView(b, SESSION, bs.id)!.asks[0]!.status, "open", "Marta never saw it");
  assert.equal(canvas(b, SESSION).status, "NEEDS_YOU");
  arrive(b, [withTo("r10", SELF, "Marta, the data is stored in Frankfurt (EU). Reference ZXCANARY79.", "2026-10-01T08:40:00.000Z", [SELF, MARTA, BOB])]);
  assert.equal(situationView(b, SESSION, bs.id)!.asks[0]!.status, "answered_by_user");
  assert.equal(canvas(b, SESSION).status, "CLEAR");

  // (c) A deferred FYI: another FYI before the date keeps the deferral; when it elapses the user sees it again.
  const c = build();
  arrive(c, [mail("a1", MARTA, "Just letting you know the review went well. Reference ZXCANARY84.", "2026-10-01T08:00:00.000Z")]);
  const cs = sitOf(c, "a1");
  assert.ok(decide(c, SESSION, { kind: "defer", situationId: cs.id, until: new Date(c.clock.nowMs() + HOUR).toISOString() }).ok);
  arrive(c, [mail("a2", MARTA, "And the slides are attached for your records. Reference ZXCANARY85.", "2026-10-01T08:30:00.000Z")]);
  assert.deepEqual([c.store.get(cs.id).state, canvas(c, SESSION).deferred, canvas(c, SESSION).status], ["deferred", 1, "CLEAR"], "nothing owed: the deferral stands");
  c.clock.advance(2 * HOUR); sync(c);
  assert.equal(canvas(c, SESSION).status, "NEEDS_YOU", "due before the timer runs");
  wake(c);
  assert.deepEqual([c.store.get(cs.id).state, c.store.get(cs.id).stateCause], ["needs_user", "DEFER_ELAPSED"]);
  assert.equal(canvas(c, SESSION).status, "NEEDS_YOU", "the user asked to see this again, and does");
  for (const t of ["timer:retry", "policy:stable"]) runTurn(c, cs.id, t);
  assert.equal(canvas(c, SESSION).status, "NEEDS_YOU");
  // The user can defer again, or dismiss; dismissing clears the deferral so it cannot come back by itself.
  assert.ok(decide(c, SESSION, { kind: "dismiss", situationId: cs.id }).ok);
  assert.equal(c.store.get(cs.id).deferredUntil, undefined);
  assert.equal(canvas(c, SESSION).status, "CLEAR");
  // But a deferred Situation that receives an ASK before the date reopens to the user at once.
  const d = build();
  arrive(d, [mail("a1", MARTA, "Just letting you know the review went well. Reference ZXCANARY86.", "2026-10-01T08:00:00.000Z")]);
  const ds = sitOf(d, "a1");
  assert.ok(decide(d, SESSION, { kind: "defer", situationId: ds.id, until: new Date(d.clock.nowMs() + HOUR).toISOString() }).ok);
  arrive(d, [mail("a3", MARTA, "Could you confirm when the migration completes? Reference ZXCANARY87.", "2026-10-01T08:30:00.000Z")]);
  assert.deepEqual([d.store.get(ds.id).state, d.store.get(ds.id).stateCause], ["needs_user", "DECISION_NEEDED"]);
});

test("74 sixth review: a merge carries the absorbed Situation's deferral; a participant named Will does not erase 'you will'; topic-less asks can be closed", () => {
  const withTo = (id: string, author: string, body: string, at: string, participants: string[]) => ({ ...mail(id, author, body, at), participants });
  // (a) Deferred y merged into x: x inherits the deferral and it comes due; the tombstone does not swallow it.
  const a = build();
  arrive(a, [mail("x1", MARTA, "Just letting you know the review went well. Reference ZXCANARY90.", "2026-10-01T08:00:00.000Z")]);
  const x = sitOf(a, "x1");
  arrive(a, [{ ...mail("y1", MARTA, "Minutes attached for your records. Reference ZXCANARY91.", "2026-10-01T08:10:00.000Z"), containerId: "th-y", title: "Minutes" }]);
  const y = sitOf(a, "y1");
  assert.notEqual(x.id, y.id);
  assert.ok(decide(a, SESSION, { kind: "defer", situationId: y.id, until: new Date(a.clock.nowMs() + HOUR).toISOString() }).ok);
  assert.ok(decide(a, SESSION, { kind: "merge", situationId: x.id, otherSituationId: y.id }).ok);
  assert.deepEqual([a.store.get(x.id).state, canvas(a, SESSION).deferred], ["deferred", 1], "the survivor carries the deferral");
  a.clock.advance(2 * HOUR); sync(a); wake(a);
  assert.deepEqual([a.store.get(x.id).state, a.store.get(x.id).stateCause, canvas(a, SESSION).status], ["needs_user", "DEFER_ELAPSED", "NEEDS_YOU"]);

  // (b) A teammate called Will is copied: "you will send" is still a request of the user.
  const b = build(); b.model.extract = silent;
  b.graph.add("Will Turner", "person", ["will@syncorp.example"], "my_team", "seed");
  arrive(b, [withTo("w1", MARTA, "You will send the signed form to legal. Reference ZXCANARY92.", "2026-10-01T08:00:00.000Z", [MARTA, SELF, "will@syncorp.example"])]);
  const bs = sitOf(b, "w1");
  assert.deepEqual(b.turns[0]!.capabilities.find((c) => c.capabilityId === "comm.understand")!.indicators, ["explicit_request"]);
  assert.deepEqual([bs.state, bs.stateCause, canvas(b, SESSION).status], ["needs_user", "POSSIBLE_ASK", "NEEDS_YOU"]);

  // (c) The model names an ask with no known topic: it is open, closable by the user's reply or their word, and does not reopen on a "thanks".
  const c = build();
  c.model.extract = () => ({ ...silent(), asks: [{ topics: [], what: "Sign the vendor form", dueStated: false }] });
  arrive(c, [mail("t1", MARTA, "Sam, could you sign the vendor form? Reference ZXCANARY93.", "2026-10-01T08:00:00.000Z")]);
  const cs = sitOf(c, "t1");
  assert.deepEqual([cs.state, cs.stateCause], ["needs_user", "DECISION_NEEDED"]);
  const ask = situationView(c, SESSION, cs.id)!.asks[0]!;
  assert.equal(ask.status, "open");
  c.model.extract = silent;
  arrive(c, [withTo("t2", SELF, "Marta, signed and attached. Reference ZXCANARY94.", "2026-10-01T08:30:00.000Z", [SELF, MARTA])]);
  assert.equal(situationView(c, SESSION, cs.id)!.asks[0]!.status, "answered_by_user");
  assert.deepEqual([c.store.get(cs.id).state, canvas(c, SESSION).status], ["resolved", "CLEAR"]);
  arrive(c, [mail("t3", MARTA, "Thanks! Reference ZXCANARY95.", "2026-10-01T08:40:00.000Z")]);
  assert.equal(canvas(c, SESSION).status, "CLEAR", "a thanks does not reopen a settled topic-less ask");
  const d = build();
  d.model.extract = () => ({ ...silent(), asks: [{ topics: [], what: "Sign the vendor form", dueStated: false }] });
  arrive(d, [mail("t1", MARTA, "Sam, could you sign the vendor form? Reference ZXCANARY96.", "2026-10-01T08:00:00.000Z")]);
  const ds = sitOf(d, "t1");
  assert.ok(decide(d, SESSION, { kind: "confirm_resolved", situationId: ds.id, itemId: situationView(d, SESSION, ds.id)!.asks[0]!.id }).ok);
  assert.equal(canvas(d, SESSION).status, "CLEAR");

  // (d) The user's reply under a case-variant of their own address still counts as sent by them.
  const e = build(); e.model.extract = silent;
  arrive(e, [mail("q1", MARTA, "Sam, could you approve the budget before Friday? Reference ZXCANARY97.", "2026-10-01T08:00:00.000Z")]);
  const es = sitOf(e, "q1");
  arrive(e, [withTo("r1", SELF.toUpperCase(), "Marta, approved. Reference ZXCANARY98.", "2026-10-01T08:30:00.000Z", [SELF.toUpperCase(), MARTA])]);
  assert.deepEqual([e.store.get(es.id).state, canvas(e, SESSION).status], ["resolved", "CLEAR"]);
});

test("75 seventh review: a named counterpart's commitment is still commitment language on the raw body; a deferral travels through split and unmerge", () => {
  const ind = (text: string) => candidateAsk({ text, selfNames: ["Sam"], priorOpenAsk: false });
  assert.deepEqual(ind("Marta will present the figures on Monday."), ["commitment_language"]);
  assert.deepEqual(ind("we'll circulate the minutes."), ["commitment_language"]);
  assert.deepEqual(ind("The deck is attached."), []);
  const a = build(); a.model.extract = silent;
  arrive(a, [mail("c1", MARTA, "Marta will present the figures on Monday. Reference ZXCANARY100.", "2026-10-01T08:00:00.000Z")]);
  assert.equal(sitOf(a, "c1").stateCause, "POSSIBLE_ASK");

  // Split: the split-off part keeps the deferral and comes due.
  const b = build();
  arrive(b, [mail("a1", MARTA, "Just letting you know the review went well. Reference ZXCANARY101.", "2026-10-01T08:00:00.000Z"), mail("a2", MARTA, "Minutes attached for your records. Reference ZXCANARY102.", "2026-10-01T08:10:00.000Z")]);
  const x = sitOf(b, "a1");
  assert.ok(decide(b, SESSION, { kind: "defer", situationId: x.id, until: new Date(b.clock.nowMs() + HOUR).toISOString() }).ok);
  const split = decide(b, SESSION, { kind: "split", situationId: x.id, eventId: b.log.byObject("a2")!.id }) as { detail: Record<string, unknown> };
  const y = String(split.detail.newSituationId);
  assert.deepEqual([b.store.get(y).state, canvas(b, SESSION).deferred], ["deferred", 2]);
  b.clock.advance(2 * HOUR); sync(b); wake(b);
  assert.equal(b.store.get(y).stateCause, "DEFER_ELAPSED");
  assert.equal(canvas(b, SESSION).status, "NEEDS_YOU");

  // Unmerge: a deferral set on the merged whole covers both halves.
  const c = build();
  arrive(c, [mail("a1", MARTA, "Just letting you know the review went well. Reference ZXCANARY103.", "2026-10-01T08:00:00.000Z")]);
  arrive(c, [{ ...mail("y1", MARTA, "Minutes attached. Reference ZXCANARY104.", "2026-10-01T08:10:00.000Z"), containerId: "th-y", title: "Minutes" }]);
  const cx = sitOf(c, "a1"), cy = sitOf(c, "y1");
  const m = decide(c, SESSION, { kind: "merge", situationId: cx.id, otherSituationId: cy.id }) as { detail: Record<string, unknown> };
  assert.ok(decide(c, SESSION, { kind: "defer", situationId: cx.id, until: new Date(c.clock.nowMs() + HOUR).toISOString() }).ok);
  assert.ok(decide(c, SESSION, { kind: "unmerge", situationId: cx.id, mergeId: String(m.detail.mergeId) }).ok);
  assert.deepEqual([c.store.get(cx.id).state, c.store.get(cy.id).state, canvas(c, SESSION).deferred], ["deferred", "deferred", 2]);
  c.clock.advance(2 * HOUR); sync(c); wake(c);
  assert.equal(canvas(c, SESSION).needsYou, 2);
});

test("76 eighth review: a topic-less commitment the user owns is open until their message to the counterpart or their word", () => {
  const withTo = (id: string, author: string, body: string, at: string, participants: string[]) => ({ ...mail(id, author, body, at), participants });
  const a = build();
  a.model.extract = (_t, tokens) => ({ ...silent(), commitments: [{ ownerToken: tokens[1]!, topics: [], what: "Send the signed form" }] });
  arrive(a, [withTo("k1", MARTA, "Sam will send the signed form to legal. Reference ZXCANARY110.", "2026-10-01T08:00:00.000Z", [MARTA, SELF])]);
  const sit = sitOf(a, "k1");
  assert.equal(situationView(a, SESSION, sit.id)!.commitments[0]!.owner, "Sam Rivera");
  assert.deepEqual([sit.state, sit.kind, canvas(a, SESSION).status], ["needs_user", "my_commitment", "NEEDS_YOU"]);
  a.model.extract = silent;
  arrive(a, [withTo("k2", SELF, "Marta, sent to legal. Reference ZXCANARY111.", "2026-10-01T08:30:00.000Z", [SELF, MARTA])]);
  assert.deepEqual([a.store.get(sit.id).state, canvas(a, SESSION).status], ["resolved", "CLEAR"]);
  const b = build();
  b.model.extract = (_t, tokens) => ({ ...silent(), commitments: [{ ownerToken: tokens[1]!, topics: [], what: "Send the signed form" }] });
  arrive(b, [withTo("k1", MARTA, "Sam will send the signed form to legal. Reference ZXCANARY112.", "2026-10-01T08:00:00.000Z", [MARTA, SELF])]);
  const bs = sitOf(b, "k1");
  assert.ok(decide(b, SESSION, { kind: "confirm_resolved", situationId: bs.id, itemId: situationView(b, SESSION, bs.id)!.commitments[0]!.id }).ok);
  assert.equal(canvas(b, SESSION).status, "CLEAR");
});

test("77 ninth review: a commitment recorded in someone else's message is owed to that author, not to a copied colleague", () => {
  const withTo = (id: string, author: string, body: string, at: string, participants: string[]) => ({ ...mail(id, author, body, at), participants });
  const sys = build();
  sys.model.extract = (_t, tokens) => ({ ...silent(), commitments: [{ ownerToken: tokens[1]!, topics: [], what: "Send the signed form" }] });
  arrive(sys, [withTo("k1", MARTA, "Sam will send the signed form to legal. Reference ZXCANARY120.", "2026-10-01T08:00:00.000Z", [MARTA, SELF, IKER])]);
  const sit = sitOf(sys, "k1");
  assert.equal(situationView(sys, SESSION, sit.id)!.commitments[0]!.owner, "Sam Rivera");
  assert.equal(sys.items.all().find((i) => i.kind === "commitment")!.counterpart, sys.graph.resolve(MARTA).id);
  sys.model.extract = silent;
  arrive(sys, [withTo("k2", SELF, "Iker, lunch at one? Reference ZXCANARY121.", "2026-10-01T08:20:00.000Z", [SELF, IKER])]);
  assert.deepEqual([sys.store.get(sit.id).state, canvas(sys, SESSION).status], ["needs_user", "NEEDS_YOU"], "mail to the colleague does not fulfil a promise to the customer");
  arrive(sys, [withTo("k3", SELF, "Marta, sent to legal. Reference ZXCANARY122.", "2026-10-01T08:40:00.000Z", [SELF, MARTA, IKER])]);
  assert.deepEqual([sys.store.get(sit.id).state, canvas(sys, SESSION).status], ["resolved", "CLEAR"]);
});

test("78 tenth review: with two external parties owed, the user's reply must reach both; a later class change re-judges who is owed", () => {
  const withTo = (id: string, author: string, body: string, at: string, participants: string[]) => ({ ...mail(id, author, body, at), participants });
  const VENDOR = "vendor@northpeak.example";
  // (a) Sam writes "I will send the form" to a customer and a vendor: mail to the vendor alone does not fulfil it.
  const a = build();
  a.model.extract = (_t, tokens) => ({ ...silent(), commitments: [{ ownerToken: tokens[0]!, topics: [], what: "Send the form" }] });
  arrive(a, [withTo("s1", SELF, "I will send the form to you both. Reference ZXCANARY130.", "2026-10-01T08:00:00.000Z", [SELF, VENDOR, MARTA])]);
  const as = sitOf(a, "s1");
  assert.deepEqual([as.state, as.kind], ["needs_user", "my_commitment"]);
  a.model.extract = silent;
  arrive(a, [withTo("s2", SELF, "Vendor, here is the form. Reference ZXCANARY131.", "2026-10-01T08:20:00.000Z", [SELF, VENDOR])]);
  assert.equal(canvas(a, SESSION).status, "NEEDS_YOU", "the customer has not had it");
  arrive(a, [withTo("s3", SELF, "Marta, here is the form. Reference ZXCANARY132.", "2026-10-01T08:30:00.000Z", [SELF, MARTA])]);
  assert.equal(canvas(a, SESSION).status, "CLEAR");
  // (b) An unseeded teammate relays the promise with the customer copied; after the user confirms him as team, the customer is who is owed.
  const b = build();
  const NEWBIE = "nora@syncorp.example";
  b.model.extract = (_t, tokens) => ({ ...silent(), commitments: [{ ownerToken: tokens[2]!, topics: [], what: "Send the form" }] });
  arrive(b, [withTo("r1", NEWBIE, "Marta, Sam will send the form. Reference ZXCANARY133.", "2026-10-01T08:00:00.000Z", [NEWBIE, MARTA, SELF])]);
  const bs = sitOf(b, "r1");
  assert.equal(situationView(b, SESSION, bs.id)!.commitments[0]!.owner, "Sam Rivera");
  const nora = b.graph.resolve(NEWBIE).id;
  const req = decide(b, SESSION, { kind: "feedback", situationId: bs.id, signal: "this_is_my_team", partyId: nora }) as { detail: Record<string, unknown> };
  assert.ok(decide(b, SESSION, { kind: "confirm_trust_change", situationId: bs.id, elevationId: req.detail.elevationId, acknowledge: "I_UNDERSTAND_INTERNAL_INFORMATION_MAY_BE_SHARED_WITH_THIS_PERSON" }).ok);
  b.model.extract = silent;
  arrive(b, [withTo("r2", SELF, "Nora, lunch? Reference ZXCANARY134.", "2026-10-01T08:20:00.000Z", [SELF, NEWBIE])]);
  assert.equal(canvas(b, SESSION).status, "NEEDS_YOU", "mail to the teammate does not fulfil a promise to the customer");
  arrive(b, [withTo("r3", SELF, "Marta, form attached. Reference ZXCANARY135.", "2026-10-01T08:30:00.000Z", [SELF, MARTA])]);
  assert.equal(canvas(b, SESSION).status, "CLEAR");
});

test("V4 e2e (26 Oct): a promise the user stated in their own message is kept by doing it - no reply is drafted for it, and it stays in front of the user", () => {
  const withTo = (id: string, author: string, body: string, at: string, participants: string[]) => ({ ...mail(id, author, body, at), participants });
  const sys = build();
  sys.model.extract = (_t, tokens) => ({ ...silent(), commitments: [{ ownerToken: tokens[0]!, topics: [], what: "Attend the workshop on Thursday" }] });
  arrive(sys, [withTo("p1", SELF, "Yes, Thursday at 14:00 still works for me. Reference ZXCANARY901.", "2026-10-01T08:00:00.000Z", [SELF, MARTA])]);
  const sit = sitOf(sys, "p1");
  assert.deepEqual([sit.state, sit.kind, sit.stateCause], ["needs_user", "my_commitment", "MY_COMMITMENT_OPEN"]);
  assert.notEqual(sys.proposals.latest(sit.id)?.status, "presented", "no reply is prepared to the user's own promise");
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU", "the promise is still shown");
  assert.match(projectSituation(sys, SESSION, sit.id)!.recommendation.move, /^You told .* you would do this/, "and the card does not offer to prepare a reply");
});

test("V4 e2e (26 Oct) who owes the next action: they ask -> Now; the user asks them back -> Waiting (their move); they write again -> Now", () => {
  const withTo = (id: string, author: string, body: string, at: string, participants: string[]) => ({ ...mail(id, author, body, at), participants });
  const sys = build();
  const ask = (what: string) => () => ({ ...silent(), asks: [{ topics: ["timeline" as const], what, dueStated: false }] });
  sys.model.extract = ask("Confirm the go-live date");
  arrive(sys, [withTo("w1", MARTA, "Could you confirm the go-live date? Reference ZXCANARY911.", "2026-10-01T08:00:00.000Z", [MARTA, SELF])]);
  const id = sitOf(sys, "w1").id;
  const place = () => { const c = projectSituation(sys, SESSION, id)!; return [c.candidateSection, c.nextMoveOwner]; };
  assert.deepEqual(place(), ["NOW", "USER"], "an ask of the user: the user owes the next action");
  // The user replies with a clarifying question of their own: nothing answered, but the next move is Marta's.
  sys.model.extract = ask("Which region should go live first?");
  arrive(sys, [withTo("w2", SELF, "Before I confirm: which region goes live first? Reference ZXCANARY912.", "2026-10-01T09:00:00.000Z", [SELF, MARTA])]);
  assert.deepEqual(place(), ["WAITING", "OTHER"], "handed back: Marta owes the answer");
  assert.notEqual(sys.proposals.latest(id)?.status, "presented", "no reply is drafted while it is their move");
  // Marta answers and asks again: the user owes the next action once more.
  sys.model.extract = ask("Confirm the date for the EU region");
  arrive(sys, [withTo("w3", MARTA, "EU first. Can you now confirm the date? Reference ZXCANARY913.", "2026-10-01T10:00:00.000Z", [MARTA, SELF])]);
  assert.deepEqual(place(), ["NOW", "USER"], "their new ask puts it back in front of the user");
});

test("V4 e2e (26 Oct): a reply that only says 'I'll get back to you' leaves the obligation with the user", () => {
  const withTo = (id: string, author: string, body: string, at: string, participants: string[]) => ({ ...mail(id, author, body, at), participants });
  const sys = build();
  sys.model.extract = () => ({ ...silent(), asks: [{ topics: ["timeline" as const], what: "Confirm the go-live date", dueStated: false }] });
  arrive(sys, [withTo("g1", MARTA, "Could you confirm the go-live date? Reference ZXCANARY921.", "2026-10-01T08:00:00.000Z", [MARTA, SELF])]);
  const id = sitOf(sys, "g1").id;
  sys.model.extract = (_t, tokens) => ({ ...silent(), commitments: [{ ownerToken: tokens[0]!, topics: ["timeline"], what: "Get back with the date" }] });
  arrive(sys, [withTo("g2", SELF, "Let me check and get back to you. Reference ZXCANARY922.", "2026-10-01T09:00:00.000Z", [SELF, MARTA])]);
  const c = projectSituation(sys, SESSION, id)!;
  assert.deepEqual([c.candidateSection, c.nextMoveOwner], ["NOW", "USER"]);
});

test("V4 e2e (26 Oct): the reader is told who wrote the message and who the reader is, by token only", () => {
  const withTo = (id: string, author: string, body: string, at: string, participants: string[]) => ({ ...mail(id, author, body, at), participants });
  const sys = build();
  const seen: string[] = [];
  sys.model.extract = (text) => { seen.push(text); return silent(); };
  arrive(sys, [withTo("h1", MARTA, "Could you confirm the go-live date? Reference ZXCANARY931.", "2026-10-01T08:00:00.000Z", [MARTA, SELF])]);
  arrive(sys, [withTo("h2", SELF, "Yes, the 15th works. Reference ZXCANARY932.", "2026-10-01T09:00:00.000Z", [SELF, MARTA])]);
  assert.match(seen[0]!, /^\[Written by PERSON_\d+\. The reader is PERSON_\d+\.\]\n/);
  assert.match(seen[1]!, /^\[Written by (PERSON_\d+) \(the reader\)\. The reader is \1\.\]\n/);
  assert.ok(seen.every((t) => !t.includes("@")), "no address reaches the model");
});
