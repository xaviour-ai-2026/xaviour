/**
 * td78 background refresh (server/vnext/ingest.ts refreshInBackground) over a fake wiring: which accounts a 15-minute tick
 * reads, and what a read costs. Proves: a quiet mailbox (no message added or deleted — label changes do not count) is one
 * GET and a renewal, nothing pulled, rebuilt or sent to the model, and the warm Dock cache is kept; new mail runs the full
 * ingest; a fresh, leased, in-flight, reconnect-required or no-longer-enrolled account is skipped without touching Gmail; a
 * previous failure is retried even when recent; a Dock read and a background run never overlap, including when the Dock
 * starts its run while the tick is mid-read; the freshness window is two ticks while the sync is on; failure diagnostics
 * are content-free.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { AuthenticatedUser } from "../identity";
import { awaitInflightForTests, BACKGROUND_DUE_MS, coldStartForTests, failureDetail, noteVerdictBacklog, refreshInBackground, syncStatusAndMaybeRefresh, type IngestWiring } from "./ingest";
import { isDormant } from "./presence";

const USER: AuthenticatedUser = { tenantId: "t-bg", userId: "u-bg", sessionId: "vnext-sync" };
const ACC = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-11-04T15:00:00.000Z");
const min = (n: number) => new Date(NOW - n * 60_000).toISOString();
const ON = { XAVIOUR_VNEXT_BACKGROUND_SYNC: "on" };

interface Src { verifiedAt: string | null; verifiedUntil: string | null; lastError: string | null; reauthRequired: boolean; leaseUntil: string | null; backfillComplete: boolean; historyId: string | null }
const healthy = (over: Partial<Src> = {}): Src => ({ verifiedAt: min(16), verifiedUntil: min(-19), lastError: null, reauthRequired: false, leaseUntil: null, backfillComplete: true, historyId: "5000", ...over });

/** Fake store + Gmail: `changed` is what the filtered GET /history answers; a full run stops at loadUserState (counted). */
function wiring(src: Src | null, opts: { changed?: boolean; checkThrows?: boolean; enrolled?: string[]; env?: Record<string, string>; slowSourceState?: () => Promise<void> } = {}) {
  const calls: string[] = [];
  let lease: { owner: string; until: number } | null = src?.leaseUntil ? { owner: "other", until: Date.parse(src.leaseUntil) } : null;
  const state = { src: src ? { ...src } : null, renewedUntil: null as string | null };
  const srcNow = () => (state.src ? { ...state.src, leaseUntil: lease && lease.until > NOW ? new Date(lease.until).toISOString() : null } : null);
  const store = {
    loadEnrollment: async () => (opts.enrolled ?? [ACC]).map((accountId) => ({ accountId, email: "u@bg.example", retentionDays: 30, openHoldDays: 90 })),
    // The row is read first and the answer arrives late (a slow query): what a concurrent Dock does meanwhile is unseen.
    sourceState: async () => { const snap = srcNow(); if (opts.slowSourceState) await opts.slowSourceState(); return snap; },
    claimIngest: async (_a: string, owner: string, seconds: number) => { calls.push("claim"); if (lease && lease.until > NOW && lease.owner !== owner) return false; lease = { owner, until: NOW + seconds * 1000 }; return true; },
    releaseIngest: async (_a: string, owner: string, backoff: number) => { calls.push(`release:${backoff}`); if (lease?.owner === owner) lease = backoff ? { owner, until: NOW + backoff * 1000 } : null; },
    renewIfUnchanged: async (_a: string, historyId: string, _at: string, until: string) => { calls.push(`renew:${historyId}`); if (state.src?.historyId !== historyId) return false; state.renewedUntil = until; return true; },
    recordSourceFailure: async (_a: string, code: string) => { calls.push(`failure:${code}`); },
    spentTodayUsd: async () => { calls.push("budget"); return 0; },
    loadUserState: async () => { calls.push("full-run"); throw new Error("full run reached (not under test here)"); },
  };
  const w: IngestWiring = {
    env: opts.env ?? ON,
    tx: async (_u, fn) => fn(store as never),
    adapter: async () => {
      calls.push("adapter");
      return { mailChangedSince: async (h: string) => { calls.push(`GET /history since ${h}`); if (opts.checkThrows) throw new Error("check failed"); return opts.changed === true; } } as never;
    },
    model: async () => { calls.push("model"); return null; },
    now: () => NOW,
  };
  return { w, calls, state, lease: () => lease };
}

describe("background refresh: dormant accounts (27 Nov 2026)", () => {
  const day = 86_400_000;
  it("no sign of the owner for more than 7 days: skipped without touching Gmail or the model", async () => {
    const f = wiring(healthy({ verifiedAt: min(20) }));
    f.w.lastActive = async () => NOW - 8 * day;
    assert.equal(await refreshInBackground(USER, ACC, f.w), "dormant");
    assert.deepEqual(f.calls, []);
  });
  it("seen within 7 days, no sign at all, or a failed lookup: read as before (an outage never pauses anyone)", async () => {
    for (const lastActive of [async () => NOW - 6 * day, async () => null, async () => { throw new Error("db down"); }]) {
      const f = wiring(healthy({ verifiedAt: min(20) }));
      f.w.lastActive = lastActive;
      assert.equal(await refreshInBackground(USER, ACC, f.w), "unchanged");
    }
  });
  it("a foreground read stamps the open (which lifts the pause); the background run never does", async () => {
    const f = wiring(healthy({ verifiedAt: min(1) }));
    const opened: string[] = [];
    f.w.opened = (u) => opened.push(u.userId);
    f.w.lastActive = async () => NOW - 30 * day;
    await syncStatusAndMaybeRefresh(USER, f.w);
    assert.deepEqual(opened, ["u-bg"]);
    await refreshInBackground(USER, ACC, f.w);
    assert.deepEqual(opened, ["u-bg"]);
  });
  it("isDormant: strictly older than 7 days; unknown is not dormant", () => {
    assert.equal(isDormant(NOW - 7 * day - 1, NOW), true);
    assert.equal(isDormant(NOW - 7 * day, NOW), false);
    assert.equal(isDormant(null, NOW), false);
  });
});

describe("background refresh: what a quiet mailbox costs", () => {
  it("no message added or deleted (label changes do not count): one GET /history, freshness renewed for two ticks, no pull, no rebuild, no model; the lease is released", async () => {
    const f = wiring(healthy());
    assert.equal(await refreshInBackground(USER, ACC, f.w), "unchanged");
    assert.deepEqual(f.calls, ["claim", "adapter", "GET /history since 5000", "renew:5000", "release:0"]);
    assert.equal(f.state.renewedUntil, new Date(NOW + 35 * 60_000).toISOString(), "35 min: a missed tick never shows 'Could not check'");
    assert.equal(f.lease(), null);
  });

  it("a message added or deleted: the full incremental run, under the budget check", async () => {
    const f = wiring(healthy(), { changed: true });
    assert.equal(await refreshInBackground(USER, ACC, f.w), "failed", "the fake full run throws at load");
    assert.ok(f.calls.includes("budget") && f.calls.includes("full-run"));
    assert.ok(!f.calls.some((c) => c.startsWith("renew")));
    assert.ok(f.calls.includes("failure:ingest_failed") && f.calls.includes("release:60"), "a failed run is recorded and backs off");
  });

  it("the check failing (throttled, offline, expired cursor) never renews anything: the full run decides and records the outcome", async () => {
    const f = wiring(healthy(), { checkThrows: true });
    await refreshInBackground(USER, ACC, f.w);
    assert.ok(f.calls.includes("full-run"));
    assert.ok(!f.calls.some((c) => c.startsWith("renew")));
  });

  it("a backfill still paging, or a source with a recorded failure, always runs in full (never the shortcut)", async () => {
    for (const src of [healthy({ backfillComplete: false }), healthy({ lastError: "transient_failure", verifiedAt: min(40), verifiedUntil: min(5) })]) {
      const f = wiring(src);
      await refreshInBackground(USER, ACC, f.w);
      assert.ok(f.calls.includes("full-run") && !f.calls.some((c) => c.startsWith("GET /history")), JSON.stringify(src));
    }
  });
});

describe("background refresh: which accounts it skips without touching Gmail", () => {
  it(`read ${BACKGROUND_DUE_MS / 60_000 - 1} min ago (by the Dock or a tick): fresh`, async () => {
    const f = wiring(healthy({ verifiedAt: min(BACKGROUND_DUE_MS / 60_000 - 1) }));
    assert.equal(await refreshInBackground(USER, ACC, f.w), "fresh");
    assert.deepEqual(f.calls, []);
  });

  it("a recent read that FAILED is retried at once (no login, no waiting for freshness to lapse)", async () => {
    const f = wiring(healthy({ verifiedAt: min(3), lastError: "ingest_failed" }));
    assert.notEqual(await refreshInBackground(USER, ACC, f.w), "fresh");
    assert.ok(f.calls.includes("claim"));
  });

  it("a lease held by another task (or a failed run's backoff): busy; reconnect required: reconnect; not the primary enrolled account: not_enrolled; ingest off: off", async () => {
    const leased = wiring(healthy({ leaseUntil: min(-4) }));
    assert.equal(await refreshInBackground(USER, ACC, leased.w), "busy");
    const reauth = wiring(healthy({ reauthRequired: true, lastError: "reauth_required" }));
    assert.equal(await refreshInBackground(USER, ACC, reauth.w), "reconnect");
    const gone = wiring(healthy(), { enrolled: [] });
    assert.equal(await refreshInBackground(USER, ACC, gone.w), "not_enrolled");
    const other = wiring(healthy(), { enrolled: ["33333333-3333-4333-8333-333333333333"] });
    assert.equal(await refreshInBackground(USER, ACC, other.w), "not_enrolled", "a disconnected or replaced account is never read");
    const off = wiring(healthy(), { env: { XAVIOUR_VNEXT_BACKGROUND_SYNC: "on", XAVIOUR_VNEXT_INGEST: "off" } });
    assert.equal(await refreshInBackground(USER, ACC, off.w), "off");
    for (const f of [leased, reauth, gone, other, off]) assert.ok(!f.calls.includes("claim") && !f.calls.includes("adapter"));
  });
});

describe("background refresh: races and the warm cache", () => {
  it("a Dock-triggered run already in flight: the tick skips (busy) and only ONE run claims the account", async () => {
    const f = wiring(healthy({ verifiedAt: min(20) }));
    assert.equal((await syncStatusAndMaybeRefresh(USER, f.w)).state, "checking");
    assert.equal(await refreshInBackground(USER, ACC, f.w), "busy");
    await awaitInflightForTests();
    assert.equal(f.calls.filter((c) => c === "claim").length, 1);
  });

  it("a Dock read that starts a run WHILE the tick is reading the source state: the tick then sees it (busy), one claim only", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let first = true;
    const f = wiring(healthy({ verifiedAt: min(20) }), { slowSourceState: async () => { if (first) { first = false; await gate; } } });
    const bg = refreshInBackground(USER, ACC, f.w); // parked inside its sourceState read
    await new Promise((r) => setImmediate(r));
    assert.equal((await syncStatusAndMaybeRefresh(USER, f.w)).state, "checking", "the Dock starts its run meanwhile");
    release();
    assert.equal(await bg, "busy");
    await awaitInflightForTests();
    assert.equal(f.calls.filter((c) => c === "claim").length, 1, "never two runs for one account");
  });

  it("a background run in flight: the Dock reads 'checking' and starts nothing of its own", async () => {
    const f = wiring(healthy({ verifiedAt: min(20) }));
    const bg = refreshInBackground(USER, ACC, f.w);
    assert.equal((await syncStatusAndMaybeRefresh(USER, f.w)).state, "checking");
    assert.equal(await bg, "unchanged");
    await awaitInflightForTests();
    assert.equal(f.calls.filter((c) => c === "claim").length, 1);
  });

  it("an 'unchanged' check keeps the user's warm Dock; a full run drops it so the next read rebuilds", async () => {
    const g = globalThis as { __xaviourVnext?: { entries: Map<string, unknown>; locks: Map<string, unknown> } };
    const cache = (g.__xaviourVnext ??= { entries: new Map(), locks: new Map() });
    const key = `${USER.tenantId}|${USER.userId}`;
    cache.entries.set(key, { accountId: "state", fingerprint: "x", system: {} });
    assert.equal(await refreshInBackground(USER, ACC, wiring(healthy()).w), "unchanged");
    assert.ok(cache.entries.has(key), "kept");
    await refreshInBackground(USER, ACC, wiring(healthy(), { changed: true }).w);
    assert.ok(!cache.entries.has(key), "dropped after a full run");
  });
});

describe("Dock-triggered refresh uses the same quiet check (the 4 Nov 'slow' alarm)", () => {
  it("an open Dock, 5 min after the last read, nothing new: one GET /history, renewed, no rebuild, no model, warm Dock kept", async () => {
    const g = globalThis as { __xaviourVnext?: { entries: Map<string, unknown>; locks: Map<string, unknown> } };
    const cache = (g.__xaviourVnext ??= { entries: new Map(), locks: new Map() });
    const key = `${USER.tenantId}|${USER.userId}`;
    cache.entries.set(key, { accountId: "state", fingerprint: "x", system: {} });
    const f = wiring(healthy({ verifiedAt: min(6) }), { env: {} });
    assert.equal((await syncStatusAndMaybeRefresh(USER, f.w)).state, "checking");
    await awaitInflightForTests();
    assert.deepEqual(f.calls, ["claim", "adapter", "GET /history since 5000", "renew:5000", "release:0"]);
    assert.ok(cache.entries.has(key), "no cold rebuild on the next poll");
    const news = wiring(healthy({ verifiedAt: min(6) }), { env: {}, changed: true });
    await syncStatusAndMaybeRefresh(USER, news.w);
    await awaitInflightForTests();
    assert.ok(news.calls.includes("full-run"), "with news the Dock run reads it in full, as before");
  });

  // 12 Nov 2026: the quiet check sat in front of the retry of unjudged notices, so after a model outage "could not read"
  // cards were only retried when new mail arrived. While a backlog is draining, a Dock-triggered run goes in full.
  it("a backlog of unjudged notices: a Dock run with no new mail goes in full while the last run made progress; never in the background; never once it stalls or is empty", async () => {
    const dock = async () => { const f = wiring(healthy({ verifiedAt: min(6) }), { env: {} }); await syncStatusAndMaybeRefresh(USER, f.w); await awaitInflightForTests(); return f.calls; };
    const quiet = ["claim", "adapter", "GET /history since 5000", "renew:5000", "release:0"];
    noteVerdictBacklog(USER, ACC, { pending: 0, settled: 0 });
    assert.deepEqual(await dock(), quiet, "no backlog: the shortcut, as before");
    noteVerdictBacklog(USER, ACC, { pending: 25, settled: 10 });
    const draining = await dock();
    assert.ok(draining.includes("full-run") && !draining.some((c) => c.startsWith("GET /history")), "backlog draining: full run, no quiet check");
    noteVerdictBacklog(USER, ACC, { pending: 25, settled: 10 });
    assert.equal(await refreshInBackground(USER, ACC, wiring(healthy()).w), "unchanged", "the background run keeps the shortcut: it never retries");
    noteVerdictBacklog(USER, ACC, { pending: 25, settled: 0 });
    assert.deepEqual(await dock(), quiet, "a run that settled nothing (model still failing) ends the retries until new mail");
    noteVerdictBacklog(USER, ACC, { pending: 3, settled: 10 });
    noteVerdictBacklog({ ...USER, userId: "someone-else" }, ACC, { pending: 0, settled: 0 });
    assert.ok((await dock()).includes("full-run"), "the flag is per user and account");
    noteVerdictBacklog(USER, ACC, { pending: 0, settled: 3 });
    assert.deepEqual(await dock(), quiet, "drained: back to the shortcut");
  });

  // Cold start (12 Nov 2026, later): the flag is in memory, so after a restart nothing knew a backlog existed and even an
  // explicit "check now" took the shortcut. The first EXPLICIT sync of a process, per user, now goes in full once: that
  // run rebuilds from stored state, retries what is eligible and records what is left.
  it("after a restart: the first explicit sync goes in full once with no new mail; automatic and background runs keep the shortcut; a failing model is asked once, not on every sync", async () => {
    const quiet = ["claim", "adapter", "GET /history since 5000", "renew:5000", "release:0"];
    const run = async (force: boolean) => { const f = wiring(healthy({ verifiedAt: min(6) }), { env: {} }); await syncStatusAndMaybeRefresh(USER, f.w, force ? { force: true } : {}); await awaitInflightForTests(); return f.calls; };
    coldStartForTests();
    assert.deepEqual(await run(false), quiet, "an automatic Dock refresh after a restart: the shortcut, as before");
    assert.equal(await refreshInBackground(USER, ACC, wiring(healthy()).w), "unchanged", "background after a restart: the shortcut");
    const first = await run(true);
    assert.ok(first.includes("full-run") && !first.some((c) => c.startsWith("GET /history")), "the first explicit sync after a restart goes in full");
    // That run failed here (the fake store throws): what is pending is now known to be unrecoverable for now, so the next explicit sync does not repeat it.
    assert.deepEqual(await run(true), quiet, "not repeated: one full attempt per process until a run reports a draining backlog");
    // The same after a run that found nothing pending, or one where the model settled nothing.
    for (const verdicts of [{ pending: 0, settled: 0 }, { pending: 3, settled: 0 }]) { coldStartForTests(); noteVerdictBacklog(USER, ACC, verdicts); assert.deepEqual(await run(true), quiet, JSON.stringify(verdicts)); }
    // A backlog that does not shrink ends the retries, even if each run "settles" something (a verdict that cannot be
    // stored is answered again every run): 25 left, then 25 left again → stop. Shrinking keeps going.
    coldStartForTests(); noteVerdictBacklog(USER, ACC, { pending: 25, settled: 1 }); noteVerdictBacklog(USER, ACC, { pending: 25, settled: 1 });
    assert.deepEqual(await run(false), quiet, "no progress between two runs: stop");
    coldStartForTests(); noteVerdictBacklog(USER, ACC, { pending: 25, settled: 10 }); noteVerdictBacklog(USER, ACC, { pending: 15, settled: 10 });
    assert.ok((await run(false)).includes("full-run"), "shrinking: keep going");
    // And a run that is draining keeps going, explicit or automatic, as before.
    coldStartForTests(); noteVerdictBacklog(USER, ACC, { pending: 3, settled: 2 });
    assert.ok((await run(false)).includes("full-run"));
  });

  it("a failed run still logs with the exact '[vnext] ingest failed' prefix the ingest-failed alarm's metric filter matches", async () => {
    const lines: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    try {
      await refreshInBackground(USER, ACC, wiring(healthy(), { changed: true }).w);
      await syncStatusAndMaybeRefresh(USER, wiring(healthy({ verifiedAt: min(6) }), { changed: true }).w);
      await awaitInflightForTests();
    } finally { console.error = orig; }
    assert.equal(lines.length, 2);
    assert.ok(lines.every((l) => l.startsWith("[vnext] ingest failed")), JSON.stringify(lines));
  });
});

describe("background refresh: freshness window and diagnostics", () => {
  it("with the sync off, a renewal keeps the original 20-minute window", async () => {
    const f = wiring(healthy(), { env: {} });
    assert.equal(await refreshInBackground(USER, ACC, f.w), "unchanged");
    assert.equal(f.state.renewedUntil, new Date(NOW + 20 * 60_000).toISOString());
  });

  it("failure diagnostics name the stage and the code, never an address, a quoted input or a long id", () => {
    const e = Object.assign(new Error("token refresh for sam.home@personal.example failed: ya29.a0AfH6SMBxxxxxxxxxxxxxxxxxxxxxxxxxx"), { code: "ECONNRESET" });
    const d = failureDetail(e, "pulling");
    assert.match(d, /^stage=pulling name=Error code=ECONNRESET msg="token refresh for <addr> failed: <id>"$/);
    assert.ok(!d.includes("@") && !d.includes("ya29"));
    const json = failureDetail(new SyntaxError(`Unexpected token 'D', "Dear Marta, the contract" is not valid JSON`), "reading");
    assert.ok(!/Dear|Marta|contract/.test(json), json);
    assert.equal(failureDetail("boom", "load"), "stage=load name=string");
    assert.equal(failureDetail(Object.assign(new Error("x"), { name: "GmailReadError", status: 429, kind: "rate_limited", reason: "rateLimitExceeded" }), "pulling"), 'stage=pulling name=GmailReadError status=429 kind=rate_limited reason=rateLimitExceeded msg="x"');
  });
});
