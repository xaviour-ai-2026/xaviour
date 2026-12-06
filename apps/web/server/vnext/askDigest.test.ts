/**
 * Ask's digest (ask.ts askDigest): people in the user's mail reach the model only as "Person N" — in the party
 * column, in titles and in reasons, full name and first name — and the answer gets the real names back. The privacy
 * notice promises third parties' names are pseudonymised before any model sees them. And (pre-release S4) askRoute:
 * a free-form question asked inside a situation reaches the model with that situation only, on the decision scenarios.
 * Run: node --import ./scripts/register-ts.mjs --test server/vnext/askDigest.test.ts
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { buildScenarios, SCENARIO_SESSION } from "../../../../vnext/src/api/scenarios.ts";
import { projectCanvas, type SituationProjection } from "../../../../vnext/src/clientProjection.ts";
import type { ModelCall } from "../../../../vnext/src/shadow/modelRouter.ts";
import type { AuthenticatedUser } from "../identity";
import { askDigest, askRoute, type OrbitWiring } from "./ask";

const card = (id: string, display: string, kind: "person" | "organisation" | "you", title: string, reason = "Waiting on your reply"): SituationProjection =>
  ({ situationId: id, candidateSection: "NOW", title, reason, dueAt: null, party: { display, kind, initials: "XX" } }) as unknown as SituationProjection;

describe("askDigest", () => {
  const active = [
    card("s1", "Laura Byrne", "person", "Lunch with Laura on Friday", "Laura Byrne asked you a question"),
    card("s2", "Sam Patel", "person", "Re: contract from Sam Patel"),
    card("s3", "Bank of Ireland", "organisation", "Your statement is ready"),
    card("s4", "Laura Byrne", "person", "Flights"),
  ];
  const { digest, hide, restore } = askDigest(active);

  it("no person's name, full or first, reaches the model", () => {
    for (const name of ["Laura", "Byrne", "Sam", "Patel"]) assert.ok(!digest.includes(name), `leaked ${name}: ${digest}`);
    assert.match(digest, /s1 \| NOW \| Lunch with Person 1 on Friday \| Person 1 \| Person 1 asked you a question/);
    assert.match(digest, /s4 \| NOW \| Flights \| Person 1 \|/, "the same person keeps the same alias");
    assert.match(digest, /s2 \| NOW \| Re: contract from Person 2 \| Person 2 \|/);
  });

  it("organisations stay named; words that only contain a name are untouched", () => {
    assert.match(digest, /s3 \| NOW \| Your statement is ready \| Bank of Ireland \|/);
    const { digest: d } = askDigest([card("s5", "Sam Lee", "person", "Samsung order shipped")]);
    assert.match(d, /Samsung order shipped/);
  });

  it("the question is hidden the same way; shared first names are left alone; names are hidden before titles are cut", () => {
    assert.equal(hide("what did sam patel want? and Laura?"), "what did Person 2 want? and Person 1?");
    const two = askDigest([card("a", "Sam Patel", "person", "Hi"), card("b", "Sam Jones", "person", "Sam called")]);
    assert.match(two.digest, /b \| NOW \| Sam called \| Person 2 \|/, "a shared first name is not guessed");
    assert.equal(two.restore("Person 1 and Person 2"), "Sam Patel and Sam Jones");
    const long = askDigest([card("c", "Sam Patel", "person", `${"x".repeat(70)} from Sam Patel today`)]);
    assert.ok(!/Sam|Pat/.test(long.digest), long.digest);
    assert.equal(askDigest([card("d", "A $& B", "person", "Hi")]).restore("Person 1"), "A $& B", "names are inserted literally");
  });

  it("a first name that is also a word is hidden only as a name; people outside the digest are hidden too", () => {
    const w = askDigest([card("w", "Will Smith", "person", "Will confirmed the venue")]);
    assert.equal(w.hide("will I be late? Will said yes"), "will I be late? Person 1 said yes");
    assert.match(w.digest, /Person 1 confirmed the venue/);
    const handled = card("h", "Maria Lopez", "person", "Old thread");
    const k = askDigest([card("x", "Bank of Ireland", "organisation", "Lunch with Maria Lopez")], [handled]);
    assert.ok(!k.digest.includes("Maria"), k.digest);
    assert.equal(k.hide("what did maria lopez say?"), "what did Person 1 say?");
  });

  it("the answer gets the real names back, without mixing Person 1 and Person 12", () => {
    assert.equal(restore("Person 1 is waiting; Person 2 sent the contract."), "Laura Byrne is waiting; Sam Patel sent the contract.");
    const many = askDigest(Array.from({ length: 12 }, (_, i) => card(`m${i}`, `Name${i} Surname`, "person", "Hello")));
    assert.equal(many.restore("Person 12 and Person 1"), "Name11 Surname and Name0 Surname");
  });
});

describe("askRoute in a situation (pre-release S4)", () => {
  const sys = buildScenarios(), loaded = { sys, session: SCENARIO_SESSION }, user = SCENARIO_SESSION as unknown as AuthenticatedUser;
  const cards = projectCanvas(sys, SCENARIO_SESSION).situations;
  const id = (t: string) => cards.find((c) => c.title.includes(t))!.situationId;
  const lines = (call: ModelCall) => call.user.split("Digest:\n")[1]!.split("\n").map((l) => l.split(" | ")[0]);
  // A stand-in model that records what it was sent and answers with `reply`; null wiring = the model is off.
  const wiring = (reply: string, calls: ModelCall[], on = true): OrbitWiring => ({
    model: async () => (on ? { backend: { modelIdFor: () => "eu.anthropic.claude-haiku-4-5-20251001-v1:0", complete: async (c: ModelCall) => { calls.push(c); return { text: reply, inputTokens: 10, outputTokens: 10, latencyMs: 1 }; } },
      budget: { reserve() {}, settle() {} } } as never : null),
    recordSpend: async () => {},
  });

  it("the model sees only the open situation, with the stricter instruction; other cards are never named", async () => {
    const calls: ModelCall[] = [];
    const a = await askRoute(user, loaded, { question: "What did Iker decide about the launch date?", situationId: id("Roadmap doc") }, wiring("Payment failed for your Acme Cloud subscription. Xaviour can't verify that from this situation.", calls));
    assert.equal(calls.length, 1);
    assert.deepEqual(lines(calls[0]!), [id("Roadmap doc")]);
    assert.match(calls[0]!.system, /one situation the user has open[\s\S]*won't guess/);
    assert.ok(!calls[0]!.user.includes("Space open"), "no day context");
    assert.ok(a.cards.every((c) => c.situationId === id("Roadmap doc")), "a title it never saw cannot become a card");
    assert.ok((a.followUps ?? []).length > 0, "follow-ups for this situation stay");
  });

  it("ambiguous questions and switching context: each request carries only its own situation; the day sees the day", async () => {
    const calls: ModelCall[] = [];
    const w = wiring("Xaviour can't verify that from this situation.", calls);
    await askRoute(user, loaded, { question: "And the other one?", situationId: id("Data residency") }, w);
    await askRoute(user, loaded, { question: "And the other one?", situationId: id("Quarterly volumes") }, w);
    await askRoute(user, loaded, { question: "And the other one?", space: "Now" }, w);
    assert.deepEqual(lines(calls[0]!), [id("Data residency")]);
    assert.deepEqual(lines(calls[1]!), [id("Quarterly volumes")]);
    assert.ok(lines(calls[2]!).length > 2 && lines(calls[2]!).includes(id("Data residency")) && !/one situation/.test(calls[2]!.system), "the day digest is unchanged");
    for (const c of calls) assert.ok(!/Marta|Nora|Vidal/.test(c.user), "people stay pseudonymised");
  });

  it("no model, a card that is gone, or a question the state answers: the verified answer, no guess", async () => {
    const calls: ModelCall[] = [];
    const off = await askRoute(user, loaded, { question: "What did Iker decide about the launch date?", situationId: id("Roadmap doc") }, wiring("x", calls, false));
    assert.match(off.text, /won't guess/); assert.equal(off.cards.length, 0);
    const gone = await askRoute(user, loaded, { question: "And the other one?", situationId: "sit-gone" }, wiring("x", calls));
    assert.equal(gone.intent, "unknown"); assert.equal(gone.cards.length, 0);
    const owner = await askRoute(user, loaded, { question: "Who owns the next move?", situationId: id("Photos from Sunday") }, wiring("x", calls));
    assert.equal(owner.owner?.who, "them");
    assert.equal(calls.length, 0, "none of these reached the model");
  });
});
