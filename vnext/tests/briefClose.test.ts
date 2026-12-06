/**
 * "Done" on any card from the Brief page (owner's ask, 16 Nov 2026): acknowledge + close. The user's word closes a card
 * that offers no closing button of its own, also one Xaviour could not fully read; a send outcome still has to be
 * answered first; the flag is refused on any other action; the journal keeps it so a restart reads the same.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { explainAttention } from "../src/attention.ts";
import { handle } from "../src/api/handler.ts";
import { projectCanvas, projectSituation } from "../src/clientProjection.ts";
import { runTurn } from "../src/orchestrator.ts";
import { cardDigest, journalEntryFor, rebuild, snapshotState, type DurableAction } from "../src/state/durable.ts";
import { arrive, build, OBJECTS, SCENARIO, SELF, SESSION, ACC } from "./fixture.ts";

const CLOSERS = new Set(["acknowledge", "confirm_settled", "resolve_live"]);
const setup = () => { const sys = build(); arrive(sys, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean)); return sys; };
const close = (sys: ReturnType<typeof build>, id: string, extra: Record<string, unknown> = {}) =>
  handle(sys, SESSION, "POST", `/api/vnext/situations/${id}/decision`, { action: "acknowledge", close: true, version: projectSituation(sys, SESSION, id)!.version, ...extra });
/** An open card that offers nothing that closes it (the case "Done" used to refuse). */
const unclosable = (sys: ReturnType<typeof build>) => projectCanvas(sys, SESSION).situations.find((c) =>
  ![c.primaryAction, ...c.secondaryActions].some((a) => a && CLOSERS.has(a.action)) && sys.store.get(c.situationId).state !== "resolved");

test("C1 Done closes a card that offers no closing action", () => {
  const sys = setup();
  const card = unclosable(sys);
  assert.ok(card, "the fixture has a card with no closing action");
  assert.equal(handle(sys, SESSION, "POST", `/api/vnext/situations/${card.situationId}/decision`, { action: "acknowledge", version: card.version }).status, 409, "a plain acknowledge is still refused (not offered)");
  assert.equal(close(sys, card.situationId).status, 200);
  assert.equal(sys.store.get(card.situationId).state, "resolved");
  assert.equal(explainAttention(sys, sys.store.get(card.situationId)).level, "quiet");
});

test("C2 Done closes a card Xaviour could not fully read, and it stays closed on the next turn", () => {
  const sys = setup();
  const card = unclosable(sys)!;
  const ev = sys.correlator.eventsOf(card.situationId).find((e) => e.source === "gmail")!;
  const r = sys.items.get(ev.id)!;
  // The model is out of budget, so the message stays unreadable on every later turn (as an unreadable one does in production).
  sys.items.set(ev.id, r.revision, r.items, "cannot_decide");
  sys.model.budget.maxCalls = 0;
  runTurn(sys, card.situationId, "test:unreadable");
  assert.equal(sys.store.get(card.situationId).understanding, "partial");
  assert.equal(close(sys, card.situationId).status, 200);
  assert.ok(sys.marks.readByUser.has(ev.id), "the unreadable message is marked read on the user's word");
  runTurn(sys, card.situationId, "test:later");
  assert.equal(sys.store.get(card.situationId).state, "resolved", "a later turn without new mail does not reopen it");
});

test("C3 a send whose outcome is unknown is not closed; the flag is refused on any other action", () => {
  const sys = setup();
  const card = unclosable(sys)!;
  const ev = sys.correlator.eventsOf(card.situationId).find((e) => e.source === "gmail")!, r = sys.items.get(ev.id)!;
  sys.items.set(ev.id, r.revision, r.items, "cannot_decide");
  const s = sys.store.get(card.situationId); s.hold = "EXECUTION_OUTCOME_UNKNOWN"; sys.store.save(s, s.version);
  const v = sys.store.get(card.situationId).version;
  assert.equal(close(sys, card.situationId).status, 409);
  assert.ok(!sys.marks.readByUser.has(ev.id), "a refused Done marks nothing read");
  assert.equal(sys.store.get(card.situationId).version, v, "and leaves the card exactly as it was");
  const other = setup(), c2 = unclosable(other)!;
  const bad = handle(other, SESSION, "POST", `/api/vnext/situations/${c2.situationId}/decision`, { action: "defer", close: true, version: c2.version });
  assert.equal(bad.status, 400);
});

test("C4 the journal keeps the close, and a rebuild from stored state applies it", () => {
  const pool: string[] = [];
  let i = 0;
  const base = snapshotState(setup(), [{ accountId: ACC.gmail, email: SELF }], [], () => (pool[i++] ??= randomUUID())).state;
  const NOW = "2026-10-01T10:00:00.000Z";
  const live = rebuild(base, { now: NOW });
  const card = unclosable(live.sys)!;
  const digest = cardDigest(live.sys, card.situationId);
  assert.equal(close(live.sys, card.situationId).status, 200);
  const entry = journalEntryFor(live.sys, live.ids, live.maxSeq, card.situationId, "decision", { action: "acknowledge", close: true }, card.version, digest)!;
  assert.equal(entry.params.close, "1");
  const action: DurableAction = { id: randomUUID(), seq: 9_001, ...entry };
  const again = rebuild({ ...base, actions: [action] }, { now: NOW });
  assert.deepEqual([again.report.applied, again.report.skipped], [1, []]);
  const anchor = again.ids.toMemory.get(entry.situationKey)!;
  assert.equal(again.sys.store.get(again.sys.correlator.situationOf(anchor)!).state, "resolved");
});
