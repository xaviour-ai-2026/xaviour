/**
 * Release 113 (20 Nov 2026): a new user's first Brief.
 *   - The first batch is the NEWEST cards (one list), not the old backlog-first order of the paced batches.
 *   - Readings may run a few at a time; the user's daily cap cannot be overrun by several starting at once.
 *   - Onboarding state: three dates in the user's preferences; "finished" is decided from what is still to read, only
 *     when the mailbox's own first read is complete and no run is going, and is shown until the user has seen it.
 * Every name is invented; the database and the model are scripted.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { backfillCandidates, eachAtOnce } from "../../src/brief/backfill.ts";
import { arrive, build, OBJECTS, SCENARIO } from "../fixture.ts";
import { markOnboardingSeen, onboardingHeader, onboardingIn, onboardingOf, phaseOf, resetOnboardingCache, setOnboarding, type Onboarding, type OnboardingStore } from "../../../apps/web/server/vnext/briefOnboarding.ts";

const ANA = { tenantId: "t2", userId: "ana", sessionId: "s" };
function sys() { const s = build(); arrive(s, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean)); return s; }
function fakeStore(initial: unknown = null) { const box = { value: initial as unknown, writes: 0, down: false }; const store: OnboardingStore = { read: async () => { if (box.down) throw new Error("db away"); return box.value; }, merge: async (_u, v) => { box.writes++; box.value = v; } }; return { box, store }; }

test("first batch order: one list, newest first, the same cards the paced order would read", () => {
  const s = sys(), now = s.clock.nowMs();
  const paced = backfillCandidates(s, new Set(), now, 100), newest = backfillCandidates(s, new Set(), now, 100, "newest");
  assert.ok(newest.length >= 1, "the fixture has an open card");
  assert.deepEqual(newest.map((e) => e.id).sort(), paced.map((e) => e.id).sort(), "the order changes, the set does not");
  for (let i = 1; i < newest.length; i++) assert.ok(newest[i - 1]!.occurredAt >= newest[i]!.occurredAt, "newest first");
  assert.equal(backfillCandidates(s, new Set(), now, 1, "newest")[0]!.id, newest[0]!.id, "the bound keeps the newest");
  assert.deepEqual(backfillCandidates(s, new Set(newest.map((e) => e.id)), now, 100, "newest"), [], "already read in this run: nothing");
});

test("several readings at once cannot overrun the user's daily cap: the ones under way are counted", async () => {
  const { briefShadowFor } = await import("../../../apps/web/server/vnext/briefShadow.ts");
  const env = { XAVIOUR_VNEXT_BRIEF_USERS: "all", XAVIOUR_VNEXT_BRIEF_SHADOW: "on", ANTHROPIC_API_KEY: "test-key-not-used", XAVIOUR_VNEXT_MODEL_DAILY_USD: "0.05" };
  let release: (v: boolean) => void = () => {};
  const held = new Promise<boolean>((ok) => { release = ok; });
  let asked = 0;
  const read = await briefShadowFor(ANA, 0.03, env, () => { asked++; return held; });
  const m = { receivedOn: "2026-11-20", subject: "s", text: "t" };
  const first = read!(m);                       // 0.03 spent: under the cap, now under way
  assert.equal(await read!(m), null, "a second one beside it would pass the cap: refused");
  assert.equal(asked, 1, "and it never got as far as the model");
  release(false);
  assert.equal(await first, null);
  const again = read!(m);                       // the first one ended without spending: room again
  assert.equal(asked, 2);
  await again;
});

test("onboarding state: off-shape values are dropped; dates only count in order", () => {
  assert.deepEqual(onboardingIn(null), {});
  assert.deepEqual(onboardingIn({ startedAt: "soon" }), {});
  assert.deepEqual(onboardingIn({ doneAt: "2026-11-20T10:00:00Z" }), {}, "finished without a start is nothing");
  assert.deepEqual(onboardingIn({ startedAt: "2026-11-20T09:00:00Z", seenAt: "2026-11-20T11:00:00Z", extra: 1 }), { startedAt: "2026-11-20T09:00:00Z" });
});

test("what the page says: nothing without a start; first, rest, then done only when nothing is left, the mailbox is read and no run is going", () => {
  const started: Onboarding = { startedAt: "2026-11-20T09:00:00Z" };
  assert.equal(phaseOf({}, { read: 9, queued: 0, backfillComplete: true, running: false }).view, null, "the pilot and earlier users: no onboarding");
  assert.equal(phaseOf(started, { read: 0, queued: 30, backfillComplete: false, running: true }).view?.phase, "first");
  assert.equal(phaseOf(started, { read: 8, queued: 22, backfillComplete: false, running: true }).view?.phase, "rest");
  for (const c of [{ backfillComplete: false, running: false }, { backfillComplete: true, running: true }]) {
    const r = phaseOf(started, { read: 8, queued: 0, ...c });
    assert.deepEqual([r.view?.phase, r.finished], ["rest", false], "nothing queued yet is not finished while mail is still arriving or a run is going");
  }
  assert.deepEqual(phaseOf(started, { read: 0, queued: 0, backfillComplete: false, running: true }).view?.phase, "first");
  const done = phaseOf(started, { read: 40, queued: 0, backfillComplete: true, running: false });
  assert.deepEqual([done.view?.phase, done.finished], ["done", true]);
  const later = phaseOf({ ...started, doneAt: "2026-11-20T12:00:00Z" }, { read: 40, queued: 3, backfillComplete: true, running: true });
  assert.deepEqual([later.view?.phase, later.finished], ["done", false], "once finished it stays finished: new mail is ordinary reading");
  assert.equal(phaseOf({ ...started, doneAt: "2026-11-20T12:00:00Z", seenAt: "2026-11-20T12:05:00Z" }, { read: 40, queued: 0, backfillComplete: true, running: false }).view, null, "seen: never again");
});

test("the list header: counts what is left from the user's cards, stores 'finished' once, and the notice goes after 'seen'", async () => {
  resetOnboardingCache();
  const s = sys(), now = s.clock.nowMs(), { box, store } = fakeStore();
  const idle = { state: "idle", backfillComplete: true };
  assert.deepEqual(await onboardingHeader(ANA, s, idle, now, store), {}, "no start: nothing on the page");
  assert.equal(await markOnboardingSeen(ANA, now, store), false, "nothing finished: nothing to mark");
  await setOnboarding(ANA, { startedAt: new Date(now).toISOString() }, store, now);
  const queued = backfillCandidates(s, new Set(), now, 1000).length;
  assert.deepEqual((await onboardingHeader(ANA, s, idle, now, store)).onboarding, { phase: "first", read: 0, queued });
  assert.equal(box.writes, 1, "still reading: nothing more is stored");
  // every card read: the same rule now finds nothing left
  s.brief = new Map(backfillCandidates(s, new Set(), now, 1000).map((e) => [e.id, {} as never]));
  assert.equal((await onboardingHeader(ANA, s, { state: "checking", backfillComplete: true }, now, store)).onboarding?.phase, "rest", "a run is still going");
  assert.equal((await onboardingHeader(ANA, s, idle, now, store)).onboarding?.phase, "done");
  assert.ok((box.value as Onboarding).doneAt, "finished is stored");
  assert.equal((await onboardingHeader(ANA, s, idle, now, store)).onboarding?.phase, "done", "shown until seen");
  assert.equal(await markOnboardingSeen(ANA, now, store), true);
  assert.deepEqual(await onboardingHeader(ANA, s, idle, now, store), {});
  const writes = box.writes;
  assert.equal(await markOnboardingSeen(ANA, now, store), true);
  assert.equal(box.writes, writes, "marking twice writes once");
});

test("onboarding reads never throw: an outage shows nothing extra; withdrawing forgets it", async () => {
  resetOnboardingCache();
  const { box, store } = fakeStore({ startedAt: "2026-11-20T09:00:00Z" });
  box.down = true;
  assert.deepEqual(await onboardingOf(ANA, store, 1), {});
  assert.deepEqual(await onboardingHeader(ANA, sys(), { state: "idle", backfillComplete: true }, 1, store), {});
  box.down = false;
  assert.deepEqual(await onboardingOf(ANA, store, 2), { startedAt: "2026-11-20T09:00:00Z" });
  await setOnboarding(ANA, null, store, 3);
  assert.deepEqual(await onboardingOf(ANA, store, 4), {});
});

test("readings a few at a time: never more than asked, every item once and in order, and a stop hands out nothing more", async () => {
  let now = 0, most = 0; const seen: number[] = [];
  const work = async (n: number) => { now++; most = Math.max(most, now); seen.push(n); await new Promise((ok) => setTimeout(ok, 5)); now--; };
  await eachAtOnce([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 4, () => false, work);
  assert.equal(most, 4, "four at once, not fewer and not more");
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  most = 0; seen.length = 0;
  await eachAtOnce([1, 2, 3], 1, () => false, work);
  assert.equal(most, 1, "the default is one at a time, as before");
  for (const odd of [0, -3, Number.NaN, 99]) { most = 0; await eachAtOnce([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], odd, () => false, work); assert.ok(most >= 1 && most <= 8, `a bad setting (${odd}) is bounded`); }
  seen.length = 0;
  await eachAtOnce([1, 2, 3, 4, 5, 6, 7, 8], 2, () => seen.length >= 2, work);
  assert.deepEqual(seen, [1, 2], "after a stop the work already started finishes and nothing new starts");
});
