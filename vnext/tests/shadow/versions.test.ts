/**
 * Beta blocker 1: stable per-Situation versions. A card's version depends only on its own Situation's durable history
 * (newest stored event, newest journal entry, the replay's own saves): identical state rebuilds identically, a restart
 * changes nothing, a correction or a new message changes that one card, and a stale version is still refused.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { handle } from "../../src/api/handler.ts";
import { buildDemo, DEMO_NOW, DEMO_SESSION } from "../../src/api/demo.ts";
import type { SituationProjection } from "../../src/clientProjection.ts";
import { journalEntryFor, rebuild, snapshotState, stableVersion, type DurableEvent, type UserState } from "../../src/state/durable.ts";
import type { Sys } from "../../src/system.ts";


/** The demo as the ingest would have stored it, with a live lease verified now. */
const ACC = "acc-gmail";
const EMAIL = "sam@syncorp.example";
const NOW = Date.parse(DEMO_NOW);
const at = (ms: number) => new Date(NOW + ms).toISOString();
type Canvas = { situations: SituationProjection[] };
const canvas = (sys: Sys): Canvas => handle(sys, DEMO_SESSION, "GET", "/api/vnext/situations", null).body as Canvas;
const versions = (sys: Sys) => new Map(canvas(sys).situations.map((s) => [s.title, s.version]));
const find = (sys: Sys, title: string) => canvas(sys).situations.find((s) => s.title.startsWith(title))!;
function demoState(): { live: Sys; state: UserState; ids: ReturnType<typeof snapshotState>["ids"]; maxSeq: number } {
  const live = buildDemo();
  const { state, ids } = snapshotState(live, [{ accountId: ACC, email: EMAIL }], ["sam.rivera@syncorp-labs.example"]);
  state.sources = [{ accountId: ACC, source: "gmail", cursor: { historyId: "1", backfillPageToken: null, backfillComplete: true, verifiedAt: DEMO_NOW, verifiedUntil: at(20 * 60_000), lastError: null, reauthRequired: false } }];
  return { live, state, ids, maxSeq: Math.max(0, ...state.events.map((e) => e.seq)) };
}
/** Every title but the ones named has the same version in both maps. */
const sameExcept = (a: Map<string, number>, b: Map<string, number>, except: string[]) => {
  for (const [t, v] of a) if (!except.some((x) => t.startsWith(x))) assert.equal(b.get(t), v, `unrelated card changed its version: ${t}`);
};

test("V1 rebuild of identical state → identical versions; a restart (another rebuild later) → the same versions", () => {
  const { state } = demoState();
  const a = rebuild(structuredClone(state), { now: DEMO_NOW }), b = rebuild(structuredClone(state), { now: DEMO_NOW });
  assert.deepEqual([...versions(a.sys)].sort(), [...versions(b.sys)].sort());
  const later = rebuild(structuredClone(state), { now: at(60_000) });
  assert.deepEqual([...versions(a.sys)].sort(), [...versions(later.sys)].sort(), "the clock does not move a version");
  assert.ok([...versions(a.sys).values()].every((v) => Number.isSafeInteger(v) && v > 0));
  assert.notEqual(stableVersion(1, 0, 1), stableVersion(2, 0, 1)); assert.notEqual(stableVersion(1, 0, 1), stableVersion(1, 5, 1)); assert.notEqual(stableVersion(1, 0, 1), stableVersion(1, 0, 2));
});

test("V2 a journaled correction on A changes A's version and no other", () => {
  const { live, state, ids, maxSeq } = demoState();
  const before = versions(rebuild(structuredClone(state), { now: DEMO_NOW }).sys);
  const notice = find(live, "Security alert");
  state.actions.push({ id: randomUUID(), seq: maxSeq + 1, ...journalEntryFor(live, ids, maxSeq, notice.situationId, "correction", { correction: "not_important" }, notice.version)! });
  const after = rebuild(structuredClone(state), { now: DEMO_NOW });
  const afterV = versions(after.sys);
  assert.notEqual(afterV.get(notice.title), before.get(notice.title), "the corrected card has a new version");
  assert.equal(find(after.sys, "Security alert").reasonCode, "CLOSED");
  sameExcept(before, afterV, [notice.title]);
  assert.deepEqual([...afterV].sort(), [...versions(rebuild(structuredClone(state), { now: DEMO_NOW }).sys)].sort(), "and that state rebuilds identically too");
});

test("V3 a new message on A changes A's version and no other", () => {
  const { state, maxSeq } = demoState();
  const before = versions(rebuild(structuredClone(state), { now: DEMO_NOW }).sys);
  const base = state.events.find((e) => e.event.meta.title.startsWith("Data residency"))!;
  const reply: DurableEvent = { id: randomUUID(), seq: maxSeq + 1, accountId: ACC, category: "human", deletedAt: null,
    event: { ...structuredClone(base.event), occurredAt: at(5 * 60_000), providerRef: { ...base.event.providerRef, objectId: "m-reply-v3", revision: "r1" }, meta: { ...structuredClone(base.event.meta), title: "Re: " + base.event.meta.title } } };
  state.events.push(reply);
  const after = versions(rebuild(structuredClone(state), { now: DEMO_NOW }).sys);
  assert.notEqual(after.get(base.event.meta.title), before.get(base.event.meta.title));
  sameExcept(before, after, [base.event.meta.title]);
});

test("V4 a stale version is still refused, strictly; the right one is accepted", () => {
  const { state } = demoState();
  const { sys } = rebuild(structuredClone(state), { now: DEMO_NOW });
  const c = find(sys, "Security alert");
  const stale = handle(sys, DEMO_SESSION, "POST", `/api/vnext/situations/${c.situationId}/correction`, { correction: "not_important", version: c.version - 1 });
  assert.equal(stale.status, 409); assert.deepEqual((stale.body as { reasons: string[] }).reasons, ["STALE_VERSION"]);
  const ok = handle(sys, DEMO_SESSION, "POST", `/api/vnext/situations/${c.situationId}/correction`, { correction: "not_important", version: c.version });
  assert.equal(ok.status, 200);
  assert.notEqual(find(sys, "Security alert").version, c.version, "a live write moves the version on");
});

test("V5 a split is deterministic: two rebuilds split the same way reach the same versions", () => {
  const { state } = demoState();
  const run = () => { const { sys } = rebuild(structuredClone(state), { now: DEMO_NOW }); const multi = sys.store.all(DEMO_SESSION).find((s) => s.state !== "merged" && sys.correlator.activeLinks(s.id).length >= 2)!; const e = sys.correlator.eventsOf(multi.id)[1]!; const created = sys.correlator.split(multi.id, e.id, "user", DEMO_SESSION); return { v: versions(sys), multi: multi.id, created }; };
  const a = run(), b = run();
  assert.deepEqual([...a.v].sort(), [...b.v].sort());
});

test("V6 a reading that changed without a new event (a verdict re-asked later) moves that card's version and no other", () => {
  const { state } = demoState();
  const before = versions(rebuild(structuredClone(state), { now: DEMO_NOW }).sys);
  const r = state.readings.find((x) => x.verdict !== null) ?? state.readings[0]!;
  const title = state.events.find((e) => e.id === r.eventId)!.event.meta.title;
  r.revision = r.revision + ":re-read";
  const after = versions(rebuild(structuredClone(state), { now: DEMO_NOW }).sys);
  const card = [...before.keys()].find((t) => t.startsWith(title.replace(/^Re:\s*/i, "").slice(0, 20)) || t === title)!;
  assert.notEqual(after.get(card), before.get(card));
  sameExcept(before, after, [card]);
});
