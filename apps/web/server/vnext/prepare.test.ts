/**
 * Reply preparation on demand over durable state (vnext/src/api/prepare.ts, server/vnext/prepare.ts, the drafter's
 * parser). On the demo rebuilt from durable state (so the model is the reading cache, as in production): opening the
 * card that needs the user's reply asks the drafter exactly once per context version, the proposal is bound to the
 * Situation, the context, the recipients from the stored thread, the anchor and the content hash; a refused draft, an
 * exhausted budget or no model prepare nothing; the parser refuses links, long numbers and invented people.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { buildStoredSystem } from "../../../../vnext/src/api/storedSystem.ts";
import { handle } from "../../../../vnext/src/api/handler.ts";
import type { SituationProjection } from "../../../../vnext/src/clientProjection.ts";
import type { SituationDetail } from "../../../../vnext/src/clientDetail.ts";
import { parseDraftOutput } from "../../../../vnext/src/shadow/draftModel.ts";
import type { DraftRequest } from "../../../../vnext/src/shadow/plumbing.ts";
import { rebuild, snapshotState } from "../../../../vnext/src/state/durable.ts";
import type { Sys } from "../../../../vnext/src/system.ts";
import { SELF } from "../../../../vnext/tests/gmailFixtures.ts";
import { at, SESSION, storedRun } from "../../../../vnext/tests/shadow/runFixture.ts";
import type { AuthenticatedUser } from "../identity";
import type { UserSystem } from "./data";
import { prepareOnOpen, resetPreparedForTests, type PrepareWiring } from "./prepare";

const USER: AuthenticatedUser = { ...SESSION, sessionId: "s" };
const NOW = new Date(at(5)).toISOString();
const list = (sys: Sys) => (handle(sys, SESSION, "GET", "/api/vnext/situations", null).body as { situations: SituationProjection[] }).situations;
const detail = (sys: Sys, id: string) => handle(sys, SESSION, "GET", `/api/vnext/situations/${id}`, null).body as SituationDetail;
const TITLE = "Data residency question REQ-4471";

/** A real shadow run over recorded Gmail (the adapter's event shape), rebuilt from durable state: no reply is prepared yet. */
let fixture: Promise<Awaited<ReturnType<typeof storedRun>>> | null = null;
async function durableDemo(): Promise<UserSystem> {
  const data = await (fixture ??= storedRun());
  const live = buildStoredSystem({ session: SESSION, accountId: "acc-syn", accountEmail: SELF, now: NOW, data });
  const { state } = snapshotState(live, [{ accountId: "acc-syn", email: SELF }]);
  state.sources = [{ accountId: "acc-syn", source: "gmail", cursor: { historyId: "5001", backfillPageToken: null, backfillComplete: true, verifiedAt: NOW, verifiedUntil: new Date(at(25)).toISOString(), lastError: null, reauthRequired: false } }];
  const r = rebuild(state, { now: NOW });
  return { sys: r.sys, session: SESSION, durable: { ids: r.ids, maxSeq: r.maxSeq } };
}
const wiring = (body: string | "budget" | "none" | "unsafe"): PrepareWiring & { calls: DraftRequest[]; spend: unknown[] } => {
  const calls: DraftRequest[] = []; const spend: unknown[] = [];
  return {
    env: {}, calls, spend,
    drafter: async () => (body === "none" ? null : async (request) => {
      calls.push(request);
      const usage = { modelClass: "strong", modelId: "fake", purpose: "comm.prepare", inputTokens: 1, outputTokens: 1, costUsd: 0.001, latencyMs: 1, outcome: "ok" };
      if (body === "budget") return { out: { failed: "budget_exceeded" as const }, usage };
      if (body === "unsafe") return { out: { body: "", citedFactIds: [] }, usage };
      return { out: { body: body.replace("{R}", request.recipientToken).replace("{S}", request.selfToken), citedFactIds: request.facts.map((f) => f.id) }, usage };
    }),
    recordSpend: async (_u, rows) => { spend.push(...rows); },
  };
};

describe("reply preparation on open", () => {
  it("over durable state nothing is prepared ahead of time; opening the card asks the drafter once and binds the proposal", async () => {
    resetPreparedForTests();
    const loaded = await durableDemo();
    const c = list(loaded.sys).find((s) => s.title.startsWith(TITLE))!;
    assert.equal(c.preparedAction, null);
    assert.deepEqual([c.reasonCode, c.nextMoveOwner], ["OPEN_ASK", "USER"]);
    const w = wiring("Hi {R},\n\nThe data is stored in Frankfurt.\n\nBest,\n{S}");
    assert.equal(await prepareOnOpen(USER, loaded, c.situationId, w), "prepared");
    assert.equal(w.calls.length, 1);
    assert.ok(w.calls[0]!.facts.length >= 1, "the drafter saw facts only");
    assert.ok(!JSON.stringify(w.calls[0]).includes("@"), "no address reaches the drafter");
    assert.equal(w.spend.length, 1, "usage recorded content-free");
    const after = list(loaded.sys).find((s) => s.situationId === c.situationId)!;
    assert.ok(after.preparedAction, "a reply is presented");
    assert.ok([after.primaryAction, ...after.secondaryActions].some((a) => a?.action === "review"));
    const d = detail(loaded.sys, c.situationId);
    assert.ok(d.prepared);
    assert.equal(d.prepared!.contextVersion, loaded.sys.store.get(c.situationId).contextVersion, "bound to the context version");
    assert.match(d.prepared!.contentHash, /^[0-9a-f]{64}$/);
    assert.equal(d.prepared!.recipients.length, 1, "one recipient: the person who asked, from the stored thread headers");
    assert.match(d.prepared!.recipients[0]!, /marta/i, "by display (the adapter stores addresses; a name is shown once one is known)");
    assert.match(d.prepared!.repliesTo.from, /marta/i);
    assert.match(d.prepared!.draft ?? "", /^Hi marta/i, "tokens re-identified at the display boundary only");
    assert.ok(!JSON.stringify(d).includes("PERSON_"), "no token leaks to the client");
    // The same context version is never asked twice in this process.
    assert.equal(await prepareOnOpen(USER, loaded, c.situationId, w), "nothing");
    assert.equal(w.calls.length, 1);
  });

  it("a rebuild (new mail arrived) drops the system that held the reply: re-opening restores the same reply without asking the model again", async () => {
    resetPreparedForTests();
    const w = wiring("Hi {R},\n\nThe data is stored in Frankfurt.\n\nBest,\n{S}");
    const first = await durableDemo();
    const c = list(first.sys).find((s) => s.title.startsWith(TITLE))!;
    assert.equal(await prepareOnOpen(USER, first, c.situationId, w), "prepared");
    const rebuilt = await durableDemo(); // a fresh system, as after any ingest
    const again = list(rebuilt.sys).find((s) => s.title.startsWith(TITLE))!;
    assert.equal(again.preparedAction, null, "the new system holds no reply until opened");
    assert.equal(await prepareOnOpen(USER, rebuilt, again.situationId, w), "prepared");
    assert.equal(w.calls.length, 1, "the paid draft is reused");
    assert.match(detail(rebuilt.sys, again.situationId).prepared?.draft ?? "", /^Hi marta/i);
  });

  it("budget exhausted, an unsafe answer, or no model: nothing is prepared, the card still needs the user, and the drafter is not asked again for the same context", async () => {
    for (const kind of ["budget", "unsafe", "none"] as const) {
      resetPreparedForTests();
      const loaded = await durableDemo();
      const c = list(loaded.sys).find((s) => s.title.startsWith(TITLE))!;
      const w = wiring(kind);
      const outcome = await prepareOnOpen(USER, loaded, c.situationId, w);
      assert.equal(outcome, kind === "none" ? "no_model" : "refused");
      const after = list(loaded.sys).find((s) => s.situationId === c.situationId)!;
      assert.equal(after.preparedAction, null);
      assert.deepEqual([after.reasonCode, after.section], ["OPEN_ASK", "Today"]);
      assert.equal(await prepareOnOpen(USER, loaded, c.situationId, w), "already_tried");
    }
  });

  it("the shadow path and cards that need nothing are left alone", async () => {
    resetPreparedForTests();
    const loaded = await durableDemo();
    const notice = list(loaded.sys).find((s) => s.title.startsWith("Your weekly deals"))!;
    const w = wiring("x");
    assert.equal(await prepareOnOpen(USER, loaded, notice.situationId, w), "nothing");
    assert.equal(await prepareOnOpen(USER, { ...loaded, durable: undefined }, notice.situationId, w), "skipped");
    assert.equal(w.calls.length, 0);
  });
});

describe("the drafter's parser", () => {
  const req: DraftRequest = { recipientToken: "PERSON_3", selfToken: "PERSON_1", facts: [{ id: "f1", text: "Data is stored in Frankfurt" }] };
  const ok = (body: string) => parseDraftOutput(JSON.stringify({ body, citedFactIds: ["f1", "zzz"] }), req);
  it("accepts a bounded plain body with the given tokens and known fact ids only", () => {
    const out = ok("Hi PERSON_3,\n\nThe data is stored in Frankfurt.\n\nBest,\nPERSON_1");
    assert.ok(out && out.body.startsWith("Hi PERSON_3"));
    assert.deepEqual(out!.citedFactIds, ["f1"]);
  });
  it("refuses links, long numbers, invented people, html, an empty or oversized body, and non-JSON", () => {
    for (const bad of ["See https://evil.example", "Call 0044123456789", "Call 555 123 4567", "Write to x@y.example", "Hi PERSON_9, hello", "<b>hi</b>", "", "x".repeat(1300)]) assert.equal(ok(bad), null, bad.slice(0, 20));
    assert.equal(parseDraftOutput("Sure! Here is the reply: Hi there", req), null);
    assert.equal(parseDraftOutput("[1,2]", req), null);
  });
});
