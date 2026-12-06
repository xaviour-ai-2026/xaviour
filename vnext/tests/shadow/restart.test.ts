/**
 * Durability over durable state (0017 shape, in memory): nothing important may depend on process memory. Each case
 * builds the state the ingest writes, then rebuilds from that state ALONE (a restart with an empty cache) and checks
 * the canvas: server restart, clock advancement (a deferral that came due; a lease that expired), a reconnect
 * requirement, a deleted message, a correction and a deferral from the journal, a Live Now resolution, an executed
 * send whose echo has not arrived, and an unknown send.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { handle } from "../../src/api/handler.ts";
import { buildDemo, DEMO_NOW, DEMO_SESSION } from "../../src/api/demo.ts";
import type { SituationProjection } from "../../src/clientProjection.ts";
import { indexOf, journalEntryFor, rebuild, snapshotState, type DurableSend, type UserState } from "../../src/state/durable.ts";
import type { Sys } from "../../src/system.ts";
import { HOUR } from "../../src/util.ts";

const ACC = "acc-gmail";
const EMAIL = "sam@syncorp.example";
const NOW = Date.parse(DEMO_NOW);
const at = (ms: number) => new Date(NOW + ms).toISOString();
type Canvas = { header: { status: string; sources: { state: string }[] }; situations: SituationProjection[] };
const canvas = (sys: Sys): Canvas => handle(sys, DEMO_SESSION, "GET", "/api/vnext/situations", null).body as Canvas;
const shape = (c: SituationProjection) => `${c.title}|${c.section}|${c.attentionLevel}|${c.reasonCode}|${c.nextMoveOwner}|${c.dueAt ?? "-"}`;
const find = (sys: Sys, title: string) => canvas(sys).situations.find((s) => s.title.startsWith(title))!;
const offered = (c: SituationProjection) => [c.primaryAction, ...c.secondaryActions].flatMap((a) => (a ? [a.action] : []));

/** The demo as the ingest would have stored it, with a live lease verified now. */
function demoState(): { live: Sys; state: UserState; ids: ReturnType<typeof snapshotState>["ids"] } {
  const live = buildDemo();
  // The demo's confirmed second address travels as a self identity; the deferral the demo itself applied is not
  // journaled by the fixture (a live process journals it through the API), so that card is compared separately.
  const { state, ids } = snapshotState(live, [{ accountId: ACC, email: EMAIL }], ["sam.rivera@syncorp-labs.example"]);
  state.sources = [{ accountId: ACC, source: "gmail", cursor: { historyId: "1", backfillPageToken: null, backfillComplete: true, verifiedAt: DEMO_NOW, verifiedUntil: at(20 * 60_000), lastError: null, reauthRequired: false } }];
  return { live, state, ids };
}

test("server restart with an empty cache: the rebuilt canvas is the same canvas, with the same stable versions", () => {
  const { live, state } = demoState();
  const a = rebuild(state, { now: DEMO_NOW });
  const b = rebuild(structuredClone(state), { now: DEMO_NOW });
  assert.deepEqual(canvas(a.sys).situations.map(shape).sort(), canvas(b.sys).situations.map(shape).sort());
  // Recovery 2026-11-05: relationship classes are seeded by the demo in process memory only (durable state carries the
  // user's own addresses, not Marta = customer). Rebuilt, Marta is someone the user never wrote to: a first contact,
  // so her unprepared question is the user's judgment (Decide) instead of Today. Everything else must be the same.
  const notDemoDecided = (x: string) => !x.startsWith("Offsite venue options") && !x.startsWith("Data residency question");
  assert.deepEqual(canvas(a.sys).situations.map(shape).filter(notDemoDecided).sort(), canvas(live).situations.map(shape).filter(notDemoDecided).sort(), "and equal to what the live process saw");
  assert.deepEqual(canvas(a.sys).situations.map((s) => [s.title, s.version]).sort(), canvas(b.sys).situations.map((s) => [s.title, s.version]).sort(), "identical state: identical versions (beta blocker 1)");
  assert.deepEqual(a.report.skipped, []);
});

test("clock advancement: the lease expires and nothing can read as CLEAR; a journaled deferral comes back when due", () => {
  const { live, state, ids } = demoState();
  // The user defers a card (journaled with the digest they saw); later the clock passes the deferral and the lease.
  const card = find(live, "Data residency");
  const until = at(2 * HOUR);
  const digest = null;
  const r = handle(live, DEMO_SESSION, "POST", `/api/vnext/situations/${card.situationId}/decision`, { action: "defer", version: card.version, until });
  assert.equal(r.status, 200);
  const maxSeq = Math.max(...state.events.map((e) => e.seq));
  state.actions.push({ id: randomUUID(), seq: maxSeq + 1, ...journalEntryFor(live, ids, maxSeq, card.situationId, "decision", { action: "defer", until }, card.version, digest)! });
  const soon = rebuild(structuredClone(state), { now: at(10 * 60_000) });
  assert.deepEqual([find(soon.sys, "Data residency").section, find(soon.sys, "Data residency").reasonCode], ["Waiting", "DEFERRED"]);
  assert.equal(canvas(soon.sys).header.sources[0]!.state, "current");
  const later = rebuild(structuredClone(state), { now: at(3 * HOUR) });
  assert.equal(later.report.applied, 1, "the journaled deferral was replayed");
  const back = find(later.sys, "Data residency");
  // Recovery 2026-11-05: rebuilt, Marta is a first contact (classes are not durable, see above): back in Decide, not Today.
  assert.deepEqual([back.section, back.reasonCode === "DEFERRED"], ["Decide", false], "the deferral came due during the downtime: the card is back in front of the user");
  assert.equal(canvas(later.sys).header.sources[0]!.state, "not_current", "the 20-minute lease is over");
  assert.notEqual(canvas(later.sys).header.status, "CLEAR");
  assert.ok(canvas(later.sys).situations.every((s) => s.freshness.sourceState === "not_current" && s.verifiedUntil === null));
});

test("reconnect required: every card reads reconnect, the canvas is DISCONNECTED, nothing offers a send", () => {
  const { state } = demoState();
  state.sources[0]!.cursor = { ...state.sources[0]!.cursor, verifiedUntil: DEMO_NOW, lastError: "reauth_required", reauthRequired: true };
  const r = rebuild(state, { now: at(60_000) });
  const c = canvas(r.sys);
  assert.deepEqual([c.header.status, c.header.sources[0]!.state], ["DISCONNECTED", "reconnect"]);
  assert.ok(c.situations.every((s) => s.freshness.sourceState === "reconnect"));
  assert.ok(c.situations.every((s) => !s.preparedAction?.executableNow));
});

test("a message deleted at the provider: tombstoned, never replayed, its Situation reads as without it", () => {
  const { state } = demoState();
  const before = rebuild(structuredClone(state), { now: DEMO_NOW });
  const payfail = find(before.sys, "Payment failed");
  const ev = state.events.find((e) => e.event.meta.title.startsWith("Payment failed"))!;
  ev.deletedAt = at(60_000);
  const after = rebuild(state, { now: at(120_000) });
  assert.equal(after.report.forgotten, 1);
  assert.ok(!canvas(after.sys).situations.some((s) => s.situationId === payfail.situationId && s.title.startsWith("Payment failed")));
});

test("a correction and a Live Now resolution survive a restart through the journal and the resolutions table", () => {
  const { live, state, ids } = demoState();
  const maxSeq = Math.max(...state.events.map((e) => e.seq));
  // Correction: "not important" on a notice card, taken on the live system and journaled as the API would.
  const notice = canvas(live).situations.find((s) => s.title.startsWith("Security alert") && s.correctionOptions.some((o) => o.correction === "not_important")) ?? canvas(live).situations.find((s) => s.correctionOptions.some((o) => o.correction === "not_important"))!;
  const cr = handle(live, DEMO_SESSION, "POST", `/api/vnext/situations/${notice.situationId}/correction`, { correction: "not_important", version: notice.version });
  assert.equal(cr.status, 200, JSON.stringify(cr.body));
  state.actions.push({ id: randomUUID(), seq: maxSeq + 1, ...journalEntryFor(live, ids, maxSeq, notice.situationId, "correction", { correction: "not_important" }, notice.version)! });
  // Live Now: "Understood" on the expiring-domain card.
  const liveCard = canvas(live).situations.find((s) => s.liveNow)!;
  const lr = handle(live, DEMO_SESSION, "POST", `/api/vnext/situations/${liveCard.situationId}/decision`, { action: "resolve_live", version: liveCard.version });
  assert.equal(lr.status, 200);
  const key = state.events.find((e) => ids.toMemory.get(e.id) && live.correlator.situationOf(ids.toMemory.get(e.id)!) === liveCard.situationId)!.id;
  state.live.push({ situationKey: key, kind: liveCard.liveNow!.kind, expiresAt: liveCard.liveNow!.expiresAt, resolvedAt: at(1_000) });
  const r = rebuild(state, { now: at(5_000) });
  assert.deepEqual(r.report.skipped, []);
  assert.equal(canvas(r.sys).situations.find((s) => s.title === notice.title)?.section, canvas(live).situations.find((s) => s.title === notice.title)?.section, "the correction reads as it did live");
  assert.equal(canvas(r.sys).situations.find((s) => s.title === liveCard.title)?.liveNow, null, "Understood survived: the item did not come back");
});

test("an executed send whose echo has not arrived: no hold, no second reply offered; an unknown send: on hold with the two answers", () => {
  const { live, state, ids } = demoState();
  const card = find(live, "Data residency");
  const anchorMem = live.proposals.latest(card.situationId)!.anchorEventId;
  const anchor = ids.toDurable.get(anchorMem)!;
  const base: DurableSend = { id: randomUUID(), accountId: ACC, situationKey: anchor, anchorEventId: anchor, contentHash: "b".repeat(64), status: "executed", draftProposalId: randomUUID(), sendProposalId: randomUUID(), sentMessageId: "sent-77" };
  const executed = rebuild({ ...structuredClone(state), sends: [base] }, { now: at(60_000) });
  const c1 = find(executed.sys, "Data residency");
  assert.notEqual(c1.reasonCode, "SEND_OUTCOME");
  assert.ok(!offered(c1).includes("review"), "sent already: no new reply is offered before the echo");
  const unknown = rebuild({ ...structuredClone(state), sends: [{ ...base, id: randomUUID(), status: "unknown", sentMessageId: null }] }, { now: at(60_000) });
  const c2 = find(unknown.sys, "Data residency");
  assert.deepEqual([c2.section, c2.reasonCode], ["Decide", "SEND_OUTCOME"]);
  assert.ok(offered(c2).includes("checked_sent") && offered(c2).includes("checked_not_sent"));
  assert.ok(!offered(c2).includes("acknowledge") && !offered(c2).includes("defer"));
  // The durable index names the Situation and its events, so retention can hold it.
  assert.ok(indexOf(unknown.sys, unknown.ids).some((i) => i.situationKey === anchor || i.eventIds.includes(anchor)));
});
