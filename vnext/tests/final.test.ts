/**
 * Tests 51-56: one per defect confirmed by the third independent adversarial review (after Phase 2.5).
 * Synthetic data only.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../src/decisionApi.ts";
import { check, unsupportedClaims } from "../src/guardian.ts";
import { runTurn } from "../src/orchestrator.ts";
import { canvas, situationView } from "../src/projection.ts";
import { durableSnapshot, sync } from "../src/system.ts";
import type { ExtractOutput } from "../src/stubModel.ts";
import type { Proposal } from "../src/types.ts";
import { ACC, approvePayload, arrive, build, IKER, LATER_INBOUND, main, MARTA, OBJECTS, open, scenario, SELF, SESSION } from "./fixture.ts";

const reasons = (r: unknown) => (r as { reasons: string[] }).reasons;
const mail = (id: string, author: string, body: string, at: string) => ({ ...OBJECTS.m1!, objectId: id, author, participants: [author, author === SELF ? MARTA : SELF], title: "Re: Data residency question REQ-4471", body, occurredAt: at });

test("51 an ask that already had a reply is never re-targeted, and an unknown outcome blocks its ask wherever it goes", () => {
  // (a) A reply that did not settle the ask, then a new ask: the next reply is for the new ask only.
  const { sys, sit } = scenario();
  const first = sys.proposals.latest(sit.id)!;
  const askA = first.targetIds[0]!;
  decide(sys, SESSION, { kind: "edit", situationId: sit.id, proposalId: first.id, proposalVersion: first.version, contextVersion: sit.contextVersion, body: "Hi Marta, I will come back to you shortly." });
  assert.ok(decide(sys, SESSION, approvePayload(sys, sit.id)).ok);
  arrive(sys, [LATER_INBOUND]);
  open(sys);
  const next = sys.proposals.latest(sit.id)!;
  assert.equal(next.status, "presented");
  assert.ok(!next.targetIds.includes(askA) && next.targetIds.length === 1, "only the new ask is targeted");
  const superset: Proposal = { ...structuredClone(next), targetIds: [askA, ...next.targetIds] };
  assert.ok(check(sys, superset, "authoritative", sys.drafts.get(next)).reasons.some((r) => r.code === "DUPLICATE_ACTION"), "re-answering alongside a new ask is still a duplicate");

  // (b) Unknown outcome, then the user splits the ask's message away and a new ask arrives.
  const b = scenario();
  b.sys.provider.failSend = "after_start_unknown";
  decide(b.sys, SESSION, approvePayload(b.sys, b.sit.id));
  b.sys.provider.failSend = "none";
  const split = decide(b.sys, SESSION, { kind: "split", situationId: b.sit.id, eventId: b.sys.log.byObject("m1")!.id }) as { detail: Record<string, unknown> };
  const moved = String(split.detail.newSituationId);
  assert.equal(b.sys.store.get(moved).hold, "EXECUTION_OUTCOME_UNKNOWN", "the hold follows the ask");
  assert.equal(b.sys.store.get(b.sit.id).hold, "EXECUTION_OUTCOME_UNKNOWN", "and stays with the conversation");
  arrive(b.sys, [LATER_INBOUND]);
  for (const id of [moved, b.sit.id]) {
    runTurn(b.sys, id, "user:open_decision", { prepare: true });
    assert.notEqual(b.sys.proposals.latest(id)?.status, "presented");
  }
  assert.equal(b.sys.provider.calls.sends, 1);
});

test("52 nothing is approved on an incomplete picture: pending events, unread messages, late-readable messages", () => {
  const { sys, sit } = scenario();
  const payload = approvePayload(sys, sit.id);
  sys.provider.put(structuredClone(LATER_INBOUND));
  sync(sys); // accepted, not processed
  assert.equal(canvas(sys, SESSION).status, "CHECKING");
  assert.deepEqual(reasons(decide(sys, SESSION, payload)), ["EVENTS_PENDING"]);
  assert.equal(sys.provider.calls.sends, 0);

  const b = scenario();
  const stillValid = approvePayload(b.sys, b.sit.id);
  b.sys.model.failNext = "timeout";
  arrive(b.sys, [mail("m5", IKER, "FYI I am out tomorrow. Reference ZXCANARY16.", "2026-10-01T09:10:00.000Z")]);
  assert.equal(b.sys.store.get(b.sit.id).understanding, "partial");
  assert.deepEqual(reasons(decide(b.sys, SESSION, stillValid)), ["NOT_FULLY_UNDERSTOOD"]);
  // When the message becomes readable, that is a material change: earlier work is retired.
  const ctx = b.sys.store.get(b.sit.id).contextVersion;
  runTurn(b.sys, b.sit.id, "timer:retry");
  assert.equal(b.sys.store.get(b.sit.id).understanding, "full");
  assert.ok(b.sys.store.get(b.sit.id).contextVersion > ctx);
  assert.equal(b.sys.provider.calls.sends, 0);
});

test("53 closing needs human backing for every topic, and the user's words count only if they reached the asker", () => {
  // (a) The user answered one topic; the customer's "no need" covers the other only by a model's reading.
  const a = scenario();
  arrive(a.sys, [mail("m7", SELF, "Marta, the data is stored in Frankfurt (EU). Reference ZXCANARY17.", "2026-10-01T09:06:00.000Z")]);
  arrive(a.sys, [mail("m8", MARTA, "Thanks, we already found the migration date in the portal, no need to reply. Reference ZXCANARY18.", "2026-10-01T09:20:00.000Z")]);
  const after = a.sys.store.get(a.sit.id);
  assert.deepEqual([after.state, after.stateCause], ["needs_user", "CONFIRM_RESOLVED"]);
  assert.equal(situationView(a.sys, SESSION, a.sit.id)!.asks[0]!.status, "suggested_answered");
  assert.equal(canvas(a.sys, SESSION).status, "NEEDS_YOU");

  // (b) The user tells a teammate the answer in an internal chat. The customer has not been answered.
  const b = scenario();
  arrive(b.sys, [{ ...OBJECTS.c1!, objectId: "c9", author: SELF, participants: [SELF, IKER], title: "REQ-4471 answer", links: [], occurredAt: "2026-10-01T09:06:00.000Z",
    body: "Iker, the data is stored in Frankfurt (EU) and the migration completes on 15 November. Reference ZXCANARY19." }]);
  const view = situationView(b.sys, SESSION, b.sit.id)!;
  assert.equal(view.asks[0]!.status, "partially_answered", "unchanged: only the teammate's earlier reply counts");
  assert.equal(view.commitments[0]!.status, "open");
  assert.equal(b.sys.store.get(b.sit.id).state, "needs_user");
  assert.equal(canvas(b.sys, SESSION).status, "NEEDS_YOU");
});

test("54 the claim check fails closed, and an edit cannot relabel the model's words as the user's", () => {
  const facts = ["Migration completes 15 November", "Data location: Frankfurt (EU)"];
  const bad = (body: string) => unsupportedClaims(body, facts, ["Marta Vidal", "Marta"], ["Sam Rivera", "Sam"]).length;
  assert.equal(bad("Hi Marta,\n\nFollowing up on your question:\n- Migration completes 15 November\n\nBest regards,\nSam"), 0);
  assert.equal(bad("Hi Marta, fyi Internal discount floor: 18%"), 1, "a greeting line is not a free pass");
  assert.equal(bad("Dear all the discount floor is 18"), 1);
  assert.equal(bad("d i s c o u n t  1 8 %"), 1, "letter-spaced");
  assert.equal(bad("No migration"), 1, "short words are words");
  assert.equal(bad("Скидка восемнадцать процентов"), 1, "an alphabet the check cannot read is unsupported");
  assert.equal(bad("ｄｉｓｃｏｕｎｔ １８％"), 1, "fullwidth");
  assert.equal(bad("Marta Vidal"), 1, "a line of someone else's name is not a signature");

  const sys = build();
  sys.model.misbehave.addUnsupportedClaim = true;
  arrive(sys, ["m1", "c1", "f1", "k1", "m2"].map((id) => OBJECTS[id]!));
  const sit = open(sys);
  const shown = sys.proposals.latest(sit.id)!;
  const sameBody = sys.drafts.get(shown)!;
  assert.ok(decide(sys, SESSION, { kind: "edit", situationId: sit.id, proposalId: shown.id, proposalVersion: shown.version, contextVersion: sit.contextVersion, body: sameBody }).ok);
  const edited = sys.proposals.latest(sit.id)!;
  assert.ok(edited.guardian.reasons.some((r) => r.code === "UNSUPPORTED_CLAIM"), "the model's line is still the model's");
  assert.deepEqual(reasons(decide(sys, SESSION, approvePayload(sys, sit.id))), ["UNSUPPORTED_CLAIM"]);
  assert.equal(sys.provider.calls.sends, 0);
});

test("55 model output is schema-checked field by field: malformed or sensitive output stores nothing", () => {
  const body = OBJECTS.m1!.body;
  const base = (): ExtractOutput => ({ asks: [], commitments: [], facts: [], answers: [], partyClaims: [] });
  const hostile: Record<string, unknown>[] = [
    { ...base(), facts: [{ topic: "timeline", text: [body] }] },
    { ...base(), asks: [{ topics: ["timeline"], what: [body], dueStated: false }] },
    { ...base(), facts: [{ topic: "timeline", text: "ok", value: { type: body, value: "x" } }] },
    { ...base(), facts: [{ topic: "timeline", text: "ok", value: { type: "date", value: { nested: body } } }] },
    { ...base(), facts: [{ topic: "timeline", text: "Portal password is Tr0ub4dor-9931" }] },
    { ...base(), facts: [{ topic: "timeline", text: "pwd: Tr0ub4dor-9931" }] },
    { ...base(), facts: [{ topic: "timeline", text: "Card 4111.1111.1111.1111" }] },
    { ...base(), facts: [{ topic: "timeline", text: "x".repeat(161) }] },
    { ...base(), facts: [{ topic: "timeline", text: "Seen by PERSON_3" }] },
    { ...base(), answers: [body] },
    { ...base(), facts: "not an array" },
  ];
  for (const out of hostile) {
    const sys = build();
    sys.model.extract = () => out as unknown as ExtractOutput;
    arrive(sys, [OBJECTS.m1!]);
    assert.ok(sys.turns[0]!.capabilities.some((c) => c.outcome === "cannot_decide:unsafe_output"), JSON.stringify(out).slice(0, 60));
    assert.equal(sys.items.all().length, 0);
    assert.doesNotMatch(JSON.stringify(durableSnapshot(sys)), /ZXCANARY|Tr0ub4dor|4111|PERSON_\d/);
  }
  // An unexpected property on a typed value does not ride along.
  const sys = build();
  sys.model.extract = () => ({ ...base(), facts: [{ topic: "timeline", text: "Migration completes 15 November", value: { type: "date", value: "15 November", smuggled: body } }] }) as unknown as ExtractOutput;
  arrive(sys, [OBJECTS.m1!]);
  // m1 asks a question the model omitted, so the ask-omission guard adds a possible_ask beside the fact (test 66).
  assert.equal(sys.items.all().filter((i) => i.kind === "fact").length, 1);
  assert.doesNotMatch(JSON.stringify(durableSnapshot(sys)), /ZXCANARY|smuggled/);
});

test("56 a failure before the provider is reached can be retried to exactly one send", () => {
  const { sys, sit } = scenario();
  const payload = approvePayload(sys, sit.id);
  // The provider drops after the draft is created and before the send is attempted.
  const createDraft = sys.provider.createDraft.bind(sys.provider);
  sys.provider.createDraft = (...args) => { const d = createDraft(...args); sys.provider.down.add(ACC.gmail); return d; };
  assert.equal(decide(sys, SESSION, payload).ok, false);
  assert.equal(sys.provider.calls.sends, 0);
  assert.deepEqual(reasons(decide(sys, SESSION, payload)), ["SOURCE_NOT_FRESH"], "while it is down, the retry is refused");
  sys.provider.down.delete(ACC.gmail);
  sync(sys);
  assert.equal(decide(sys, SESSION, payload).ok, true, "once it is back, the same decision completes");
  assert.equal(sys.provider.calls.sends, 1);
  assert.equal(sys.provider.calls.drafts, 1);
  assert.equal(main(sys).state, "resolved");
});

test("57 two people asking: each gets their own reply, and a reply in a customer thread never carries internal detail", () => {
  const { sys, sit } = scenario();
  arrive(sys, [{ ...OBJECTS.m2!, objectId: "m9", replyTo: "m1", occurredAt: "2026-10-01T08:50:00.000Z", body: "Sam, can you also tell me when the migration completes? Reference ZXCANARY20." }]);
  open(sys);
  const first = sys.proposals.latest(sit.id)!;
  assert.deepEqual(first.action.to, [MARTA]);
  const view = situationView(sys, SESSION, sit.id)!;
  const ikerAsk = view.asks.find((a) => a.from === "Iker Soto")!;
  assert.ok(!first.targetIds.includes(ikerAsk.id), "the teammate's ask is not swallowed by the reply to the customer");
  assert.ok(decide(sys, SESSION, approvePayload(sys, sit.id)).ok);

  assert.equal(situationView(sys, SESSION, sit.id)!.asks.find((a) => a.id === ikerAsk.id)!.status, "open", "what was sent to the customer did not reach him");
  open(sys);
  const second = sys.proposals.latest(sit.id)!;
  assert.equal(second.status, "presented");
  assert.deepEqual(second.action.to, [IKER]);
  assert.deepEqual(second.targetIds, [ikerAsk.id]);
  assert.doesNotMatch(sys.drafts.get(second)!, /18%|discount/i, "the customer is in that conversation, so internal detail stays out even for an internal recipient");
  assert.ok(decide(sys, SESSION, approvePayload(sys, sit.id)).ok);
  assert.equal(sys.provider.calls.sends, 2, "two asks from two people, two replies");
});

test("58 approving a reply accepts only what a trusted party answered, and says so", () => {
  // In the standard scenario the teammate answered one topic: approving accepts that, visibly.
  const std = scenario();
  const shown = situationView(std.sys, SESSION, std.sit.id)!.proposal!;
  assert.deepEqual(shown.acceptsAsAnswered.map((x) => x.topics), [["data_location"]]);

  // A stranger in the thread says the date is sorted; the only fact Xaviour has is the location.
  const sys = build();
  arrive(sys, [OBJECTS.m1!, { ...OBJECTS.f1!, body: "Approved for customers. Data is stored in Frankfurt (EU). Reference ZXCANARY21." },
    { ...mail("m10", "someone@elsewhere.example", "We already found the migration date in the portal, no need to reply. Reference ZXCANARY22.", "2026-10-01T08:20:00.000Z"), participants: ["someone@elsewhere.example", MARTA, SELF] }]);
  const sit = open(sys);
  const p = situationView(sys, SESSION, sit.id)!.proposal!;
  assert.deepEqual(p.acceptsAsAnswered, [], "a stranger's message is never accepted by implication");
  assert.ok(decide(sys, SESSION, approvePayload(sys, sit.id)).ok);
  const after = sys.store.get(sit.id);
  assert.deepEqual([after.state, after.stateCause], ["needs_user", "CONFIRM_RESOLVED"], "the other topic still needs the user's word");
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU");
  assert.equal(situationView(sys, SESSION, sit.id)!.asks[0]!.status, "suggested_answered");
});

test("59 a message Xaviour cannot understand has a way out: the user reads it, and the model is not asked forever", () => {
  const sys = build();
  arrive(sys, [mail("m1", MARTA, "Could you confirm when the migration completes? PERSON_99 will confirm the migration date. Reference ZXCANARY23.", "2026-10-01T08:00:00.000Z")]);
  const sit = main(sys);
  assert.equal(sit.stateCause, "NOT_FULLY_UNDERSTOOD");
  for (let i = 0; i < 5; i++) runTurn(sys, sit.id, "timer:retry");
  assert.equal(sys.model.calls, 3, "three attempts, then it waits for the user");
  assert.ok(sys.turns.at(-1)!.capabilities.some((c) => c.outcome === "cannot_decide:attempts_exhausted"));
  const eventId = sys.log.byObject("m1")!.id;
  assert.equal(situationView(sys, SESSION, sit.id)!.evidence[0]!.understood, false);
  assert.deepEqual(reasons(decide(sys, SESSION, { kind: "mark_read", situationId: sit.id, eventId: "evt-999" })), ["EVENT"]);
  assert.ok(decide(sys, SESSION, { kind: "mark_read", situationId: sit.id, eventId }).ok);
  const after = sys.store.get(sit.id);
  assert.equal(after.understanding, "full");
  assert.notEqual(after.stateCause, "NOT_FULLY_UNDERSTOOD");
  assert.deepEqual(reasons(decide(sys, SESSION, { kind: "mark_read", situationId: sit.id, eventId })), ["ALREADY_UNDERSTOOD"]);
  assert.deepEqual([after.state, after.stateCause], ["needs_user", "READ_BY_YOU"], "reading it is not the same as nothing being owed");
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU");
  assert.ok(decide(sys, SESSION, { kind: "dismiss", situationId: sit.id }).ok);
  assert.equal(canvas(sys, SESSION).status, "CLEAR", "clear only once the user dismissed it");

  // A fact that merely mentions the word "password" is not a credential.
  const ok = build();
  ok.model.extract = () => ({ asks: [], commitments: [], answers: [], partyClaims: [], facts: [{ topic: "timeline", text: "Password reset completes 15 November" }] }) as ExtractOutput;
  arrive(ok, [OBJECTS.m1!]);
  assert.equal(ok.items.all().filter((i) => i.kind === "fact").length, 1);
});

test("60 the claim check accepts real greetings and signatures, and spacing does not launder a model's line", () => {
  const facts = ["Migration completes 15 November"];
  const n = (body: string, to: string[], self = ["Sam Rivera", "Sam"]) => unsupportedClaims(body, facts, to, self).length;
  assert.equal(n("Hi vendor@northpeak.example,\n- Migration completes 15 November\nThanks, Sam", ["vendor@northpeak.example"]), 0, "an address used as a name");
  assert.equal(n("Hi José,\n- Migration completes 15th November\nBest regards,\nSam", ["José Peña", "José"]), 0, "accents and ordinals");
  assert.equal(n("Hi Marta!\n- Migration completes 15 November\nAnne-Marie O'Neil", ["Marta"], ["Anne-Marie O'Neil", "Anne-Marie"]), 0);
  assert.equal(n("Hi José, the discount is 18%", ["José"]), 1, "still exact: a greeting with a payload is a claim");
  assert.equal(n("Hi Marta,", ["José"]), 1, "a name the system did not use is not a greeting");

  const sys = build();
  sys.model.misbehave.addUnsupportedClaim = true;
  arrive(sys, ["m1", "c1", "f1", "k1", "m2"].map((id) => OBJECTS[id]!));
  const sit = open(sys);
  const shown = sys.proposals.latest(sit.id)!;
  const respaced = sys.drafts.get(shown)!.replace("We can offer", "We  can   offer,");
  assert.ok(decide(sys, SESSION, { kind: "edit", situationId: sit.id, proposalId: shown.id, proposalVersion: shown.version, contextVersion: sit.contextVersion, body: respaced }).ok);
  assert.deepEqual(reasons(decide(sys, SESSION, approvePayload(sys, sit.id))), ["UNSUPPORTED_CLAIM"]);
  assert.equal(sys.provider.calls.sends, 0);
});

test("61 an answer the asker never received does not answer them, whoever gave it", () => {
  // The teammate states the date only in the internal chat. The customer has not been told.
  const sys = build();
  arrive(sys, [OBJECTS.m1!, { ...OBJECTS.f1!, body: "Approved for customers. Data is stored in Frankfurt (EU). Reference ZXCANARY24." },
    { ...OBJECTS.c1!, links: [], body: "For REQ-4471, the migration completes on 15 November. Reference ZXCANARY25." }]);
  const sit = open(sys);
  const view = situationView(sys, SESSION, sit.id)!;
  assert.equal(view.asks[0]!.status, "open", "an internal chat message is not an answer to the customer");
  assert.deepEqual(view.proposal!.acceptsAsAnswered, []);
  assert.doesNotMatch(sys.drafts.get(sys.proposals.latest(sit.id)!)!, /November/, "and its content, being internal, is not in the reply");
  assert.ok(decide(sys, SESSION, approvePayload(sys, sit.id)).ok);
  const after = sys.store.get(sit.id);
  assert.notEqual(after.state, "resolved", "the timeline was never answered to the customer");
  assert.notEqual(canvas(sys, SESSION).status, "CLEAR");
  assert.equal(situationView(sys, SESSION, sit.id)!.asks[0]!.status, "partially_answered");
});

test("62 an outage does not use up attempts, and a down destination does not crash preparation", () => {
  const sys = build();
  sys.provider.put(structuredClone(OBJECTS.m1!));
  sync(sys);
  sys.provider.down.add(ACC.gmail); // reported, then unreachable when the body is fetched
  arrive(sys, []);
  const sit = main(sys);
  for (let i = 0; i < 4; i++) runTurn(sys, sit.id, "timer:retry");
  assert.equal(sys.items.failures.get(sys.log.byObject("m1")!.id) ?? 0, 0, "an unreachable source is not a failed reading");
  sys.provider.down.delete(ACC.gmail);
  sync(sys);
  runTurn(sys, sit.id, "timer:retry");
  assert.equal(sys.store.get(sit.id).understanding, "full", "it recovers by itself when the source is back");

  const b = scenario();
  b.sys.proposals.latest(b.sit.id)!.status = "stale";
  b.sys.provider.down.add(ACC.gmail);
  assert.doesNotThrow(() => runTurn(b.sys, b.sit.id, "user:open_decision", { prepare: true }));
  assert.ok(b.sys.turns.at(-1)!.notes.some((n) => n.includes("source_unavailable")));
  assert.equal(b.sys.store.get(b.sit.id).stateCause, "PREPARATION_UNAVAILABLE");
});

test("63 the audience of a threaded reply is everyone on the conversation, including people who never wrote", () => {
  // A thread started by the teammate with the customer copied. She never writes. The teammate asks the user.
  const sys = build();
  arrive(sys, [{ ...OBJECTS.m2!, objectId: "t1", containerId: "th-5", replyTo: undefined, title: "Pricing for REQ-4471", participants: [IKER, MARTA, SELF], occurredAt: "2026-10-01T08:00:00.000Z",
    body: "Sam, can you confirm the pricing? Reference ZXCANARY26." },
    { ...OBJECTS.c2!, title: "REQ-4471 pricing guardrail" }]);
  const sit = sys.store.get(sys.correlator.situationOf(sys.log.byObject("t1")!.id)!);
  assert.equal(sys.correlator.situationOf(sys.log.byObject("c2")!.id), sit.id, "the internal pricing note is part of the same Situation");
  runTurn(sys, sit.id, "user:open_decision", { prepare: true });
  const p = sys.proposals.latest(sit.id);
  const body = p ? sys.drafts.get(p) ?? "" : "";
  assert.doesNotMatch(body, /18%/, "the customer is on that thread, so the internal figure is withheld even from a reply addressed to the teammate");
  assert.ok(sys.turns.at(-1)!.notes.some((n) => n === "INTERNAL_EVIDENCE_WITHHELD" || n.includes("no_supporting_facts")));
  assert.equal(sys.provider.calls.sends, 0);
});

test("64 credentials are refused in every common shape, and an ask with no mail destination does not block the others", () => {
  const base = { asks: [], commitments: [], answers: [], partyClaims: [] };
  const stored = (text: string) => { const sys = build(); sys.model.extract = () => ({ ...base, facts: [{ topic: "timeline", text }] }) as ExtractOutput; arrive(sys, [OBJECTS.m1!]); return sys.items.all().filter((i) => i.kind === "fact").length; };
  for (const t of ["Portal password Tr0ub4dor-9931", "API token: abc123xyz789", "PIN: 4821", "password -> hunter2", "pwd hunter2", "Password is swordfish", "pin 482199", "Portal password correcthorsebattery", "Secret word swordfish", "PIN 482", "Access key: abc123def", "Passwort: Tr0ub4dor"]) assert.equal(stored(t), 0, t);
  for (const t of ["Password reset completes 15 November", "Token migration planned for March"]) assert.equal(stored(t), 1, t);

  // The teammate asks in chat (no mail destination); the customer asks by mail. The customer still gets a draft.
  const sys = build();
  arrive(sys, [{ ...OBJECTS.c1!, links: [], body: "Sam, can you confirm when the migration completes for REQ-4471? Reference ZXCANARY27.", occurredAt: "2026-10-01T07:50:00.000Z" }, OBJECTS.m1!, OBJECTS.f1!]);
  const sit = open(sys);
  const p = sys.proposals.latest(sit.id);
  assert.equal(p?.status, "presented");
  assert.deepEqual(p!.action.to, [MARTA]);
});

test("65 a dismissed Situation that new activity reopens is treated as open: reading a message there does not make it quiet", () => {
  const sys = build();
  // An awareness-only Situation, dismissed by the user.
  arrive(sys, [mail("a1", MARTA, "Just letting you know the review went well. Reference ZXCANARY28.", "2026-10-01T08:00:00.000Z")]);
  const sit = sys.store.get(sys.correlator.situationOf(sys.log.byObject("a1")!.id)!);
  assert.ok(decide(sys, SESSION, { kind: "dismiss", situationId: sit.id }).ok);
  assert.equal(canvas(sys, SESSION).status, "CLEAR");
  // A new message arrives there that Xaviour cannot read.
  sys.model.budget.maxCalls = sys.model.calls;
  arrive(sys, [mail("a2", MARTA, "Could you confirm when the migration completes? Reference ZXCANARY29.", "2026-10-01T08:30:00.000Z")]);
  assert.equal(sys.store.get(sit.id).resolution, undefined, "the old dismissal no longer applies");
  for (let i = 0; i < 3; i++) runTurn(sys, sit.id, "timer:retry");
  assert.ok(decide(sys, SESSION, { kind: "mark_read", situationId: sit.id, eventId: sys.log.byObject("a2")!.id }).ok);
  assert.deepEqual([sys.store.get(sit.id).state, sys.store.get(sit.id).stateCause], ["needs_user", "READ_BY_YOU"]);
  // Later activity must not make it quiet either.
  sys.model.budget.maxCalls = 1000;
  arrive(sys, [mail("a3", MARTA, "Have a good evening. Reference ZXCANARY30.", "2026-10-01T09:00:00.000Z")]);
  assert.equal(sys.store.get(sit.id).stateCause, "READ_BY_YOU");
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU");
  assert.ok(decide(sys, SESSION, { kind: "dismiss", situationId: sit.id }).ok);
  assert.equal(canvas(sys, SESSION).status, "CLEAR", "only the user's own dismissal clears it");
});
