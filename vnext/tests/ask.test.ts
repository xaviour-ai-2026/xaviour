/**
 * Orbit, Ask Xaviour: answers come from the projection alone (titles, reasons, waiting blocks), never bodies; a
 * drafting request opens the matching Situation and never sends; the composer's output is checked like a prepared reply.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { askDeterministic, intentOf, matchSituation } from "../src/api/ask.ts";
import { composePrompt, composeRequestOf, parseComposeOutput } from "../src/api/compose.ts";
import { buildDemo, DEMO_SESSION } from "../src/api/demo.ts";
import { handle } from "../src/api/handler.ts";
import { projectCanvas } from "../src/clientProjection.ts";

test("Q1 intents are read from the question's own words; drafting wins over the topic it names", () => {
  assert.equal(intentOf("What am I waiting on?"), "waiting");
  assert.equal(intentOf("Who haven't I replied to?"), "unreplied");
  assert.equal(intentOf("Anything important I missed?"), "important");
  assert.equal(intentOf("What needs me today?"), "now");
  assert.equal(intentOf("What do I need to decide?"), "decide");
  assert.equal(intentOf("What did you handle and why?"), "handled");
  assert.equal(intentOf("Draft a response to Marta about the deadline"), "draft");
  assert.equal(intentOf("Why is this here?", "sit-3"), "this");
  assert.equal(intentOf("Tell me a joke"), "unknown");
});

test("Q2 waiting, unreplied, now and decide answers name only cards the projection holds, with the waiting block", () => {
  const sys = buildDemo();
  const w = askDeterministic(sys, DEMO_SESSION, { question: "What am I waiting on?" });
  assert.equal(w.intent, "waiting"); assert.ok(w.cards.length >= 1);
  const { situations } = projectCanvas(sys, DEMO_SESSION);
  for (const c of w.cards) { const s = situations.find((x) => x.situationId === c.situationId)!; assert.equal(s.candidateSection, "WAITING"); if (s.waiting) assert.match(c.line, /owes .* · since /); }
  assert.ok(w.cards.some((c) => /owes .* · since /.test(c.line)), "at least one card carries who · owed · since");
  const u = askDeterministic(sys, DEMO_SESSION, { question: "Who haven't I replied to?" });
  assert.ok(u.cards.some((c) => c.title.startsWith("Data residency")), "the customer's open ask");
  for (const c of u.cards) assert.equal(situations.find((x) => x.situationId === c.situationId)!.nextMoveOwner, "USER");
  const n = askDeterministic(sys, DEMO_SESSION, { question: "What needs me now?" });
  assert.match(n.text, /need/); assert.ok(n.cards.every((c) => ["NOW", "DECIDE"].includes(situations.find((x) => x.situationId === c.situationId)!.candidateSection)));
  const d = askDeterministic(sys, DEMO_SESSION, { question: "What do I need to decide?" });
  assert.ok(d.cards.every((c) => situations.find((x) => x.situationId === c.situationId)!.candidateSection === "DECIDE"));
  const h = askDeterministic(sys, DEMO_SESSION, { question: "What did you handle?" });
  assert.match(h.text, /handled/); assert.ok(h.cards.every((c) => situations.find((x) => x.situationId === c.situationId)!.candidateSection === "HANDLED"));
  const txt = JSON.stringify([w, u, n, d, h]);
  assert.doesNotMatch(txt, /https?:|\bmsg-|threadId|objectId/, "no link, no provider id");
});

test("Q3 'draft a response to X' finds the person's Situation and only opens it: the reply is prepared on open, never sent", () => {
  const sys = buildDemo();
  const { situations } = projectCanvas(sys, DEMO_SESSION);
  const marta = situations.find((c) => c.title.startsWith("Data residency"))!;
  assert.equal(matchSituation(situations, "Draft a response to Marta")?.situationId, marta.situationId);
  const a = askDeterministic(sys, DEMO_SESSION, { question: "Draft a reply to Marta" });
  assert.deepEqual([a.intent, a.open?.situationId], ["draft", marta.situationId]);
  assert.match(a.text, /approve before anything is sent/);
  const none = askDeterministic(sys, DEMO_SESSION, { question: "Write an email to Zebediah" });
  assert.equal(none.open, null);
  // Through the handler: bounded body, same answer; the composer route has no model in the slice.
  const r = handle(sys, DEMO_SESSION, "POST", "/api/vnext/ask", { question: "What am I waiting on?", space: "Waiting" });
  assert.equal(r.status, 200); assert.equal((r.body as { intent: string }).intent, "waiting");
  assert.equal(handle(sys, DEMO_SESSION, "POST", "/api/vnext/ask", { question: "x".repeat(501) }).status, 400);
  assert.equal(handle(sys, DEMO_SESSION, "POST", "/api/vnext/ask", { question: "hi", situationId: "../etc" }).status, 200, "a malformed id is ignored, not trusted");
  assert.equal(handle(sys, DEMO_SESSION, "POST", "/api/vnext/compose", { intent: "say hello" }).status, 503);
  assert.equal(handle(sys, null, "POST", "/api/vnext/ask", { question: "hi" }).status, 401);
});

test("Q4 the composer: the user's words go to the model as a role-addressed request; output is refused when unsafe", () => {
  const p = composePrompt({ to: "editor@dailypost.example", intent: "ask if Thursday 3pm works for the demo", tone: "warm" })!;
  assert.doesNotMatch(p.user, /dailypost|@/, "the recipient is a role, never an address");
  assert.match(p.user, /Thursday 3pm/);
  assert.equal(composePrompt({ to: "", intent: "   " }), null);
  assert.deepEqual(parseComposeOutput('{"subject":"Demo on Thursday?","body":"Hi,\\n\\nWould Thursday at 3pm work for a short demo?\\n\\nThanks"}'), { subject: "Demo on Thursday?", body: "Hi,\n\nWould Thursday at 3pm work for a short demo?\n\nThanks" });
  for (const bad of ['{"subject":"x","body":"see https://evil.example"}', '{"subject":"x","body":"call +353 87 123 4567"}', '{"subject":"x","body":"Dear [Name], hello"}', '{"subject":"x","body":"ref 1234567"}', '{"subject":"","body":"hi"}', 'not json', '{"subject":"x","body":"<b>hi</b>"}'])
    assert.equal(parseComposeOutput(bad), null, bad);
  assert.deepEqual(composeRequestOf({ to: " a@b.example ", intent: " hello ", tone: "formal", about: "Demo" }), { to: "a@b.example", intent: "hello", tone: "formal", about: "Demo" });
  assert.equal(composeRequestOf({ intent: "" }), null);
});
