/**
 * Ask in context (recovery 2026-11-06): ownership of the next move, a person's open items, honest draft answers and
 * follow-ups the state can answer — all from the projection of the decision scenarios (src/api/scenarios.ts), never from
 * who else is on a thread. Run: node --test tests/askContext.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { askDeterministic, intentOf } from "../src/api/ask.ts";
import { askQueryOf } from "../src/api/handler.ts";
import { buildScenarios, SCENARIO_SESSION } from "../src/api/scenarios.ts";
import { projectCanvas } from "../src/clientProjection.ts";

const sys = buildScenarios();
const cards = projectCanvas(sys, SCENARIO_SESSION).situations;
const byTitle = (t: string) => { const c = cards.find((x) => x.title.includes(t)); assert.ok(c, t); return c!; };
const ask = (question: string, extra: { situationId?: string; partyRef?: string } = {}) => askDeterministic(sys, SCENARIO_SESSION, { question, ...extra });

test("intents: ownership, person, prepare, why", () => {
  assert.equal(intentOf("Who owes the next action?"), "owner");
  assert.equal(intentOf("Who is waiting on whom?"), "owner");
  assert.equal(intentOf("What do I owe Marta?"), "person");
  assert.equal(intentOf("Can you prepare a response?"), "draft");
  assert.equal(intentOf("Why does this need my attention?", "sit-1"), "this");
});

test("ownership per class: yours, theirs, resolved, unknown — never guessed", () => {
  assert.equal(ask("Who owns the next move?", { situationId: byTitle("Data residency").situationId }).owner?.who, "you");
  const photos = ask("Who owns the next move?", { situationId: byTitle("Photos from Sunday").situationId });
  assert.equal(photos.owner?.who, "them"); assert.match(photos.text, /Elena Ruiz owes you/);
  assert.equal(ask("Who owns the next move?", { situationId: byTitle("Saturday ridge hike").situationId }).owner?.who, "resolved");
  const roadmap = ask("Who owns the next move?", { situationId: byTitle("Roadmap doc").situationId });
  assert.equal(roadmap.owner?.who, "unknown"); assert.match(roadmap.text, /can't establish/);
  const unchecked = ask("Who owns the next move?", { situationId: byTitle("Renewal terms for Quayside").situationId });
  assert.equal(unchecked.owner?.who, "unknown"); assert.match(unchecked.relationship ?? "", /couldn't check/);
});

test("a person: what you owe them and what they owe you, with where the relationship comes from", () => {
  const marta = byTitle("Data residency");
  const a = ask("What do I owe Marta?", { situationId: marta.situationId });
  assert.equal(a.intent, "person"); assert.match(a.text, /You owe Marta Vidal one thing/);
  const nora = byTitle("Quarterly volumes");
  assert.match(ask("What do I owe her?", { partyRef: nora.party.ref }).relationship ?? "", /written to .* before, though not recently/);
  assert.match(ask("What do I owe them?", { situationId: byTitle("Payment failed").situationId }).text, /isn't a person/);
});

test("drafts follow the engagement rules: ready → approve first; first contact → none; never a promise", () => {
  const ready = ask("Can you prepare a response?", { situationId: byTitle("Data residency").situationId });
  assert.equal(ready.open?.situationId, byTitle("Data residency").situationId); assert.match(ready.text, /you approve before anything is sent/);
  const cold = ask("Can you prepare a response?", { situationId: byTitle("Introduction from Marta").situationId });
  assert.match(cold.text, /won't draft a reply/); assert.doesNotMatch(cold.text, /prepares the reply/);
  const hike = ask("Can you prepare a response?", { situationId: byTitle("Saturday ridge hike").situationId });
  assert.doesNotMatch(hike.text, /prepares the reply|ready for you/);
});

test("follow-ups are only what the state can answer; a draft is offered only when one is possible", () => {
  const onReady = ask("Why does this need my attention?", { situationId: byTitle("Data residency").situationId }).followUps ?? [];
  assert.ok(onReady.includes("Can you prepare a response?")); assert.ok(!onReady.includes("Why does this need my attention?"));
  const onCold = ask("Why does this need my attention?", { situationId: byTitle("Introduction from Marta").situationId }).followUps ?? [];
  assert.ok(!onCold.includes("Can you prepare a response?"));
  assert.ok((ask("What needs me today?").followUps ?? []).length <= 3);
});

test("the request body accepts only an opaque person reference", () => {
  assert.equal(askQueryOf({ question: "What do I owe her?", partyRef: "0123456789abcdef" })?.partyRef, "0123456789abcdef");
  assert.equal(askQueryOf({ question: "x", partyRef: "marta@caldera-bank.example" })?.partyRef, undefined);
});

test("a question nothing verified answers gets no unrelated cards and no guess", () => {
  const roadmap = byTitle("Roadmap doc");
  const a = ask("What did Iker decide about the launch date?", { situationId: roadmap.situationId });
  assert.equal(a.intent, "unknown"); assert.equal(a.cards.length, 0); assert.match(a.text, /won't guess/);
  assert.equal(intentOf("What needs my decision?"), "decide");
  assert.match(ask("Who owns the next move?", { situationId: byTitle("Photos from Sunday").situationId }).text, /Elena Ruiz owes you an answer: confirm/);
});

test("pre-release S4: inside a situation, the day's list questions answer about that situation only; the day is unchanged", () => {
  const roadmap = byTitle("Roadmap doc").situationId;
  for (const q of ["Is this overdue?", "What is the deadline?", "Have I replied to this?", "What should I do now?", "Who am I waiting on?", "What needs my decision?"]) {
    const a = ask(q, { situationId: roadmap });
    assert.equal(a.intent, "this", q); assert.ok(a.cards.every((c) => c.situationId === roadmap), q);
  }
  // Switching context: the same question in another situation is about that one; from the day it is the day's list.
  assert.deepEqual(ask("Have I replied to this?", { situationId: byTitle("Photos from Sunday").situationId }).cards.map((c) => c.situationId), [byTitle("Photos from Sunday").situationId]);
  assert.ok(ask("What should I do now?").cards.length > 1);
  assert.equal(ask("What should I do now?").intent, "now");
  // A card that is gone is said to be gone, never answered with the day.
  for (const q of ["Is this overdue?", "And the other one?", "Who owns the next move?", "Who is waiting on whom?", "What did you handle?"]) assert.deepEqual([ask(q, { situationId: "sit-gone" }).text, ask(q, { situationId: "sit-gone" }).cards.length], ["That card is no longer here.", 0], q);
});
