/**
 * Journaling on durable state (server/vnext/stateData.ts via http.ts): every decision or correction the API applies is
 * appended (append-only) with the card version the user acted on and the newest event their canvas held; a Live Now
 * "Understood" is kept; nothing else is written; and when the write fails the user is told it failed (500) rather than
 * shown a decision the database does not hold. A recording writer stands in for Postgres (the SQL itself is covered by
 * vnext/tests/shadow/stateStorePg.test.ts against the proposed schema, rolled back).
 */
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { buildDemo, DEMO, DEMO_NOW, DEMO_SESSION } from "../../../../vnext/src/api/demo.ts";
import { rebuild, snapshotState, type DurableAction, type DurableEvent, type DurableLive, type UserState } from "../../../../vnext/src/state/durable.ts";
import type { SituationProjection } from "../../../../vnext/src/clientProjection.ts";
import type { AuthenticatedUser } from "../identity";
import { engineSendPort } from "./engineSendPort";
import { handleVnextApi, type VnextDeps } from "./http";
import { reconcileSends, type EngineReads, type JournalWriter } from "./stateData";
import type { ExecutionRecord } from "../actions/repository";
import type { DurableSend } from "../../../../vnext/src/state/durable.ts";

const USER: AuthenticatedUser = { tenantId: "t-j", userId: "u-j", sessionId: "s" };
const SELF = "me@j.example";
const NOW = Date.parse("2026-10-05T09:05:00.000Z");
const ev = (n: number, author: string, title: string, category: string): DurableEvent => ({
  id: randomUUID(), seq: n, accountId: "acc-j", category, deletedAt: null,
  event: { tenantId: USER.tenantId, userId: USER.userId, source: "gmail", type: "message.received", providerRef: { connector: "gmail", accountId: "acc-j", objectId: `o${n}`, containerId: `c${n}`, revision: "1" },
    occurredAt: `2026-10-05T0${n}:00:00.000Z`, meta: { author, participants: [SELF], title, tokens: [], links: [], attachmentNames: [] } },
});

function setup(writer: JournalWriter, reconcile = false) {
  const events = [ev(1, "pat@client.example", "Contract question", "human"), ev(2, "news@shop.example", "Weekly deals", "promo")];
  const state: UserState = { session: { tenantId: USER.tenantId, userId: USER.userId }, accounts: [{ accountId: "acc-j", email: SELF }], selfIdentities: [], events, readings: [], evidence: [], actions: [], live: [],
    sources: [{ accountId: "acc-j", source: "gmail", cursor: { historyId: "1", backfillPageToken: null, backfillComplete: true, verifiedAt: "2026-10-05T09:00:00.000Z", verifiedUntil: "2026-10-05T09:20:00.000Z", lastError: null, reauthRequired: false } }], sends: [] };
  const r = rebuild(state, { now: new Date(NOW).toISOString(), reconcile });
  const loaded = { sys: r.sys, session: state.session, durable: { ids: r.ids, maxSeq: r.maxSeq } };
  const deps: VnextDeps = {
    env: { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: "t-j:u-j" }, apiUser: async () => USER, pageUser: async () => USER,
    load: async () => loaded, sendPort: (u) => engineSendPort(u, null), prepare: async () => "skipped" as const, recovery: () => ({ resolve: async (_s: string, sends: { id: string }[]) => ({ outcomes: sends.map((x) => ({ id: x.id, as: "failed" as const })), refused: [] }) }), sync: async () => ({ state: "idle" as const, checkedAt: null, lastError: null, firstRead: false, since: null, progress: null, backfillComplete: true }), journal: () => writer, now: () => NOW, webDir: "/nonexistent",
  };
  return { deps, events };
}
const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost:3000${path}`, { method, headers: body ? { "content-type": "application/json", origin: "http://localhost:3000" } : {}, body: body ? JSON.stringify(body) : undefined });
const cards = async (deps: VnextDeps) => ((await (await handleVnextApi(req("GET", "/api/vnext/situations"), deps)).json()) as { situations: SituationProjection[] }).situations;

describe("vNext journaling on durable state", () => {
  it("a decision and a correction are appended exactly as applied: Situation key, card version, newest event seen", async () => {
    const appended: Omit<DurableAction, "id" | "seq">[] = [];
    const { deps, events } = setup({ appendAction: async (a) => { appended.push(a); return { id: randomUUID(), seq: 100 + appended.length }; }, recordLiveResolution: async () => {} });
    const human = (await cards(deps)).find((c) => c.title === "Contract question")!;
    const r1 = await handleVnextApi(req("POST", `/api/vnext/situations/${human.situationId}/decision`, { action: "mark_read", version: human.version }), deps);
    assert.equal(r1.status, 200);
    const deals = (await cards(deps)).find((c) => c.title === "Weekly deals")!;
    assert.equal((await handleVnextApi(req("POST", `/api/vnext/situations/${deals.situationId}/correction`, { correction: "xaviour_got_this_wrong", version: deals.version }), deps)).status, 200);
    // The card as the user saw it travels with the entry (16 hex), so a replay never applies it to a card that changed.
    assert.ok(appended.every((a) => /^[0-9a-f]{16}$/.test(String(a.params.d))));
    assert.deepEqual(appended.map(({ params: { d: _d, ...rest }, ...a }) => ({ ...a, params: rest })), [
      { situationKey: events[0]!.id, basedOnSeq: 2, kind: "decision", action: "mark_read", params: {}, cardVersion: human.version },
      { situationKey: events[1]!.id, basedOnSeq: 2, kind: "correction", action: "xaviour_got_this_wrong", params: {}, cardVersion: deals.version },
    ]);
  });

  // Learning increment (2026-11-12): feedback reaches the journal through the same HTTP path as any correction.
  it("with the learning switch: 'got this right' and a reason on 'got this wrong' are appended; without it neither is offered", async () => {
    const appended: Omit<DurableAction, "id" | "seq">[] = [];
    const writer: JournalWriter = { appendAction: async (a) => { appended.push(a); return { id: randomUUID(), seq: 100 + appended.length }; }, recordLiveResolution: async () => {} };
    const on = setup(writer, true).deps;
    const post = async (deps: VnextDeps, title: string, body: Record<string, unknown>) => { const c = (await cards(deps)).find((x) => x.title === title)!; return (await handleVnextApi(req("POST", `/api/vnext/situations/${c.situationId}/correction`, { ...body, version: c.version }), deps)).status; };
    const deals = (await cards(on)).find((c) => c.title === "Weekly deals")!;
    assert.deepEqual(deals.correctionOptions.find((o) => o.correction === "xaviour_got_this_wrong")?.aspects?.length, 6);
    assert.equal(await post(on, "Weekly deals", { correction: "xaviour_got_this_right" }), 200);
    assert.equal(await post(on, "Weekly deals", { correction: "xaviour_got_this_right" }), 409, "asked once");
    assert.equal(await post(on, "Weekly deals", { correction: "xaviour_got_this_wrong", aspect: "importance" }), 200);
    assert.deepEqual(appended.map((a) => [a.kind, a.action, a.params.aspect]), [["correction", "xaviour_got_this_right", undefined], ["correction", "xaviour_got_this_wrong", "importance"]]);
    appended.length = 0;
    const off = setup(writer).deps;
    const plain = (await cards(off)).find((c) => c.title === "Weekly deals")!;
    assert.ok(plain.correctionOptions.every((o) => o.correction !== "xaviour_got_this_right" && !("aspects" in o)));
    assert.equal(await post(off, "Weekly deals", { correction: "xaviour_got_this_right" }), 400, "unknown name, as before the feature");
    assert.deepEqual(appended, []);
  });

  it("refused, read-only and non-journal requests write nothing", async () => {
    const appended: unknown[] = [];
    const { deps } = setup({ appendAction: async (a) => { appended.push(a); return { id: "x", seq: 1 }; }, recordLiveResolution: async () => { appended.push("live"); } });
    const human = (await cards(deps)).find((c) => c.title === "Contract question")!;
    await handleVnextApi(req("GET", `/api/vnext/situations/${human.situationId}`), deps);
    assert.equal((await handleVnextApi(req("POST", `/api/vnext/situations/${human.situationId}/decision`, { action: "mark_read", version: human.version - 1 }), deps)).status, 409);
    assert.equal((await handleVnextApi(req("POST", `/api/vnext/situations/${human.situationId}/decision`, { action: "resolve_live", version: human.version }), deps)).status, 409, "not live: refused");
    assert.deepEqual(appended, []);
  });

  it("when the journal write fails, the user is told it failed: never a 200 for a decision the database does not hold", async () => {
    const { deps } = setup({ appendAction: async () => { throw new Error("db down"); }, recordLiveResolution: async () => {} });
    const human = (await cards(deps)).find((c) => c.title === "Contract question")!;
    const r = await handleVnextApi(req("POST", `/api/vnext/situations/${human.situationId}/decision`, { action: "mark_read", version: human.version }), deps);
    assert.equal(r.status, 500);
    assert.deepEqual(await r.json(), { error: "internal_error", message: "Something went wrong on our side. Please try again." });
  });

  it("a Live Now resolution is kept as such (the same item never returns after a restart)", async () => {
    // The demo's registrar notice has a CONFIRMED deadline today: a real Live Now item, as durable state.
    const { state } = snapshotState(buildDemo(), [{ accountId: DEMO.gmail, email: DEMO.self }]);
    const domain = state.events.find((e) => e.event.meta.title.startsWith("Your domain"))!;
    const only: UserState = { ...state, events: [domain], readings: state.readings.filter((r) => r.eventId === domain.id), evidence: state.evidence.filter((c) => c.eventId === domain.id), sources: state.sources.filter((x) => x.accountId === DEMO.gmail) };
    const r = rebuild(only, { now: DEMO_NOW });
    const lives: DurableLive[] = [];
    const user = { ...DEMO_SESSION, sessionId: "s" };
    const deps: VnextDeps = {
      env: { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: `${DEMO_SESSION.tenantId}:${DEMO_SESSION.userId}` }, apiUser: async () => user, pageUser: async () => user,
      load: async () => ({ sys: r.sys, session: DEMO_SESSION, durable: { ids: r.ids, maxSeq: r.maxSeq } }), sendPort: (u) => engineSendPort(u, null),
      prepare: async () => "skipped" as const, recovery: () => ({ resolve: async (_s: string, sends: { id: string }[]) => ({ outcomes: sends.map((x) => ({ id: x.id, as: "failed" as const })), refused: [] }) }), sync: async () => ({ state: "idle" as const, checkedAt: null, lastError: null, firstRead: false, since: null, progress: null, backfillComplete: true }), journal: () => ({ appendAction: async () => ({ id: "x", seq: 1 }), recordLiveResolution: async (l) => { lives.push(l); } }), now: () => Date.parse(DEMO_NOW), webDir: "/nonexistent",
    };
    const card = (await cards(deps))[0]!;
    assert.equal(card.liveNow?.kind, "deadline_soon", "precondition: a live item");
    assert.equal((await handleVnextApi(req("POST", `/api/vnext/situations/${card.situationId}/decision`, { action: "resolve_live", version: card.version }), deps)).status, 200);
    assert.deepEqual(lives.map((l) => [l.situationKey, l.kind, l.expiresAt]), [[domain.id, "deadline_soon", card.liveNow!.expiresAt]]);
  });
});

describe("vNext stuck sends are settled from the engine's records before every rebuild", () => {
  const NOWMS = Date.parse("2026-10-05T10:00:00.000Z");
  const base = { accountId: "acc", situationKey: "k", anchorEventId: "a", contentHash: "h", draftProposalId: "pd", sentMessageId: null, claimUntil: null };
  const exec = (state: string, ref: Record<string, unknown> = {}) => ({ id: "e", state, googleResourceRef: ref }) as unknown as ExecutionRecord;
  async function run(sends: DurableSend[], execs: Record<string, ExecutionRecord[]>, proposals: Record<string, { expiresAt: string } | null> = {}) {
    const writes: [string, unknown][] = [];
    const reads: EngineReads = {
      listExecutionsForProposal: (async (_u: AuthenticatedUser, id: string) => { if (id === "p-broken") throw new Error("db down"); return execs[id] ?? []; }) as EngineReads["listExecutionsForProposal"],
      getProposal: (async (_u: AuthenticatedUser, id: string) => proposals[id] ?? null) as unknown as EngineReads["getProposal"],
      getLiveConfirmation: (async (_u: AuthenticatedUser, id: string) => (id === "p10" ? { id: "conf" } : null)) as unknown as EngineReads["getLiveConfirmation"],
    };
    const n = await reconcileSends(USER, sends, { reconcileSend: async (id, change) => { writes.push([id, change]); return true; } }, reads, NOWMS);
    return { n, writes };
  }
  it("settles what the engine proves, and leaves what is genuinely in doubt or still being driven", async () => {
    const r = await run([
      { ...base, id: "s1", status: "sending", sendProposalId: null },                                  // never proposed: not sent
      { ...base, id: "s2", status: "sending", sendProposalId: "p2" },                                  // ran: executed
      { ...base, id: "s3", status: "unknown", sendProposalId: "p3" },                                  // failed before the provider: not sent
      { ...base, id: "s4", status: "unknown", sendProposalId: "p4" },                                  // started, outcome unknown: stays held
      { ...base, id: "s5", status: "sending", sendProposalId: "p5" },                                  // never ran, proposal still live: left alone
      { ...base, id: "s6", status: "sending", sendProposalId: "p6" },                                  // never ran, proposal expired: not sent
      { ...base, id: "s7", status: "sending", sendProposalId: "p7", claimUntil: "2026-10-05T10:01:00.000Z" }, // claimed now: untouched
      { ...base, id: "s8", status: "executed", sendProposalId: "p8" }, { ...base, id: "s9", status: "authorized", sendProposalId: null },
      { ...base, id: "s10", status: "sending", sendProposalId: "p10" },                                // expired but still confirmable: left alone
      { ...base, id: "s11", status: "sending", sendProposalId: "p-broken" },                           // engine read fails: left held, no throw
    ], { p2: [exec("SUCCEEDED", { messageId: "sent-2" })], p3: [exec("FAILED_FINAL")], p4: [exec("UNKNOWN_NEEDS_RECONCILE")], p7: [exec("SUCCEEDED", { messageId: "x" })] },
       { p5: { expiresAt: "2026-10-05T10:20:00.000Z" }, p6: { expiresAt: "2026-10-05T09:00:00.000Z" }, p10: { expiresAt: "2026-10-05T09:00:00.000Z" } });
    assert.deepEqual(r.writes, [
      ["s1", { status: "failed", reason: "RECONCILED_NOT_SENT" }],
      ["s2", { status: "executed", sentMessageId: "sent-2" }],
      ["s3", { status: "failed", reason: "RECONCILED_NOT_SENT" }],
      ["s6", { status: "failed", reason: "RECONCILED_NOT_SENT" }],
    ]);
    assert.equal(r.n, 4);
  });
});
