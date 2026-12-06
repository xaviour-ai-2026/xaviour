/**
 * Non-blocking first load (2026-09-22): GET /api/data must answer at once —
 * last good snapshot, or an honest cold placeholder — while the Gmail sync
 * runs in the background. These tests drive store.ts through its seams with a
 * fake sync runner and a fake clock: no Gmail, no Postgres.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountContext } from "../google/accountContext";
import {
  _resetStateForTests, _setClockForTests, _setSyncRunnerForTests, _setSignalLifeFactoryForTests,
  getSnapshot, getSnapshotNonBlocking, getSyncStatus, isSyncInFlight, type Snapshot,
} from "./store";
import { coldSnapshot, phaseFor } from "./snapshotLifecycle";
import type { SignalLifeStore, SignalLives } from "./signalLifecycle";

// Signal lifecycle is durable Postgres state in production; here the fake account id must never reach a database.
const memoryLife = (): SignalLifeStore => { const r: SignalLives = {}; return { read: async () => structuredClone(r), update: async (fn) => { fn(r); } }; };

process.env.XAVIOUR_STATE = "json"; // no Postgres: the env loads from the (absent) legacy cache — empty state
const user: AuthenticatedUser = { tenantId: "t-first", userId: "u-first", sessionId: "s" };
// The fake runner never touches ctx; only account.id is read by ensureEnv.
const ctx = { account: { id: "acct-1" } } as unknown as GoogleAccountContext;

/** A minimal real-looking snapshot the fake sync "builds". */
function built(n: number): Snapshot {
  return { ...coldSnapshot({ inFlight: false, lastError: null, lastSuccessAt: 0 }), summary: { dayLabel: "d", messagesUnderstood: n, handledQuietly: 0, agentStatus: `built ${n}`, health: "up_to_date", healthLabel: "Up to date", statusDetail: [] } };
}

/** A sync we control from the outside: resolve/reject it whenever the test decides. */
function controllable() {
  let resolve!: (s: Snapshot) => void;
  let reject!: (e: Error) => void;
  let calls = 0;
  const runner = () => { calls += 1; return new Promise<Snapshot>((res, rej) => { resolve = res; reject = rej; }); };
  return { runner, resolve: (s: Snapshot) => resolve(s), reject: (e: Error) => reject(e), calls: () => calls };
}

const tick = () => new Promise((r) => setImmediate(r));
let t = 1_000_000;
const silence = () => { const orig = console.error; console.error = () => undefined; return () => { console.error = orig; }; };

describe("first load never blocks on the Gmail sync", () => {
  beforeEach(() => { _resetStateForTests(user); t = 1_000_000; _setClockForTests(() => t); _setSignalLifeFactoryForTests(memoryLife); });
  afterEach(() => { _setSyncRunnerForTests(null); _setClockForTests(null); _setSignalLifeFactoryForTests(null); _resetStateForTests(user); });

  it("cold session: returns the placeholder immediately, starts the sync, fabricates nothing", async () => {
    const sync = controllable();
    _setSyncRunnerForTests(sync.runner);
    const snap = await getSnapshotNonBlocking(user, ctx);
    assert.equal(snap.summary.syncPhase, "cold");
    assert.equal(snap.connected, true, "the account IS linked — cold is not 'not connected'");
    assert.equal(snap.summary.health, "indexing");
    assert.deepEqual([snap.decisions, snap.review, snap.waiting, snap.people, snap.signals], [[], [], [], [], []]);
    assert.equal(snap.summary.messagesUnderstood, 0);
    assert.equal(sync.calls(), 1, "sync started in the background");
    assert.equal(isSyncInFlight(user), true);
  });

  it("a sync slower than any request timeout does not delay the response (simulated >60 s)", async () => {
    const sync = controllable(); // never resolves during this test
    _setSyncRunnerForTests(sync.runner);
    const started = Date.now();
    await getSnapshotNonBlocking(user, ctx);
    t += 61_000; // the wall clock moves past the ALB limit; the sync is still running
    const again = await getSnapshotNonBlocking(user, ctx);
    assert.ok(Date.now() - started < 1_000, "answered without waiting for the sync");
    assert.equal(again.summary.syncPhase, "cold");
    assert.equal(sync.calls(), 1, "no second sync started while one is in flight");
  });

  it("duplicate requests coalesce onto ONE sync; completion is served on the next request", async () => {
    const sync = controllable();
    _setSyncRunnerForTests(sync.runner);
    await Promise.all([getSnapshotNonBlocking(user, ctx), getSnapshotNonBlocking(user, ctx), getSnapshotNonBlocking(user, ctx)]);
    assert.equal(sync.calls(), 1);
    sync.resolve(built(42));
    await tick();
    const snap = await getSnapshotNonBlocking(user, ctx);
    assert.equal(snap.summary.syncPhase, "ready");
    assert.equal(snap.summary.messagesUnderstood, 42);
    assert.equal(sync.calls(), 1, "a fresh snapshot is served from cache, no new sync");
  });

  it("existing cached snapshot: returned at once; when stale, the refresh runs behind it (phase syncing)", async () => {
    const sync = controllable();
    _setSyncRunnerForTests(sync.runner);
    await getSnapshotNonBlocking(user, ctx);
    sync.resolve(built(1));
    await tick();
    t += 6 * 60_000; // past the 5-min TTL
    const stale = await getSnapshotNonBlocking(user, ctx);
    assert.equal(stale.summary.messagesUnderstood, 1, "last good data, not a placeholder");
    assert.equal(stale.summary.syncPhase, "syncing");
    assert.equal(sync.calls(), 2, "background refresh started");
    sync.resolve(built(2));
    await tick();
    const fresh = await getSnapshotNonBlocking(user, ctx);
    assert.equal(fresh.summary.messagesUnderstood, 2);
    assert.equal(fresh.summary.syncPhase, "ready");
  });

  it("sync failure while cold (e.g. Gmail 403 rateLimitExceeded): phase failed with the reason, 60 s cool-down, then retry", async () => {
    const restore = silence();
    try {
      const sync = controllable();
      _setSyncRunnerForTests(sync.runner);
      await getSnapshotNonBlocking(user, ctx);
      const err = new Error("Gmail API GET /messages/x failed (403) reason=rateLimitExceeded");
      err.name = "GmailApiError";
      sync.reject(err);
      await tick();
      const failed = await getSnapshotNonBlocking(user, ctx);
      assert.equal(failed.summary.syncPhase, "failed");
      assert.equal(failed.connected, true);
      assert.match(failed.summary.statusDetail?.[0] ?? "", /rateLimitExceeded/);
      assert.equal(sync.calls(), 1, "no immediate retry inside the cool-down");
      t += 30_000;
      await getSnapshotNonBlocking(user, ctx);
      assert.equal(sync.calls(), 1, "still cooling down at 30 s");
      t += 31_000;
      const retrying = await getSnapshotNonBlocking(user, ctx);
      assert.equal(sync.calls(), 2, "retried after the 60 s cool-down");
      assert.equal(retrying.summary.syncPhase, "cold");
      sync.resolve(built(7));
      await tick();
      assert.equal((await getSnapshotNonBlocking(user, ctx)).summary.syncPhase, "ready");
      assert.equal(getSyncStatus(user).lastError, null, "error cleared by the success");
    } finally { restore(); }
  });

  it("sync failure with a last good snapshot: keeps the data, marks the issue, phase failed", async () => {
    const restore = silence();
    try {
      const sync = controllable();
      _setSyncRunnerForTests(sync.runner);
      await getSnapshotNonBlocking(user, ctx);
      sync.resolve(built(5));
      await tick();
      t += 6 * 60_000;
      await getSnapshotNonBlocking(user, ctx);
      sync.reject(new Error("boom"));
      await tick();
      const snap = await getSnapshotNonBlocking(user, ctx);
      assert.equal(snap.summary.messagesUnderstood, 5);
      assert.equal(snap.summary.syncPhase, "failed");
      assert.equal(snap.summary.health, "issue");
      assert.match(snap.summary.agentStatus, /showing last good data/);
    } finally { restore(); }
  });

  it("internal callers (mutations / Ask): wait only while cold, never behind a stale refresh", async () => {
    const sync = controllable();
    _setSyncRunnerForTests(sync.runner);
    let settled = false;
    const p = getSnapshot(user, ctx).then((s) => { settled = true; return s; });
    await tick();
    assert.equal(settled, false, "cold: the internal caller waits for real data");
    sync.resolve(built(3));
    assert.equal((await p).summary.messagesUnderstood, 3);
    t += 6 * 60_000;
    const stale = await getSnapshot(user, ctx); // stale: served at once, refresh in background
    assert.equal(stale.summary.messagesUnderstood, 3);
    assert.equal(stale.summary.syncPhase, "syncing");
    assert.equal(sync.calls(), 2);
  });

  it("not connected: the explicit empty state, no sync started", async () => {
    const sync = controllable();
    _setSyncRunnerForTests(sync.runner);
    const snap = await getSnapshotNonBlocking(user, null);
    assert.equal(snap.connected, false);
    assert.equal(sync.calls(), 0);
  });

  it("phaseFor: the four phases from the sync status", () => {
    assert.equal(phaseFor(false, { inFlight: true, lastError: null, lastSuccessAt: 0 }), "cold");
    assert.equal(phaseFor(true, { inFlight: true, lastError: null, lastSuccessAt: 1 }), "syncing");
    assert.equal(phaseFor(true, { inFlight: false, lastError: "x", lastSuccessAt: 1 }), "failed");
    assert.equal(phaseFor(true, { inFlight: false, lastError: null, lastSuccessAt: 1 }), "ready");
  });
});
