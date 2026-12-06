/**
 * The request-triggered refresh in the app (server/vnext/ingest.ts) over a fake wiring: when the list read starts a
 * run and what the header says meanwhile. Proves: a stale source starts ONE background run and reads "checking"; a
 * burst of reads starts no second run; a lease held elsewhere reads "checking" without a run; a fresh source reads
 * "idle" and starts nothing; a reconnect requirement reads "reconnect"; a failed read reads "degraded", never renews
 * freshness and keeps a backoff; the trigger switched off starts nothing; a broken store never throws into the page.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { AuthenticatedUser } from "../identity";
import { awaitInflightForTests, runIngest, startBriefFirst, syncStatusAndMaybeRefresh, type IngestWiring } from "./ingest";

const USER: AuthenticatedUser = { tenantId: "t-ing", userId: "u-ing", sessionId: "s" };
const ACC = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-10-06T10:00:00.000Z");
const min = (n: number) => new Date(NOW - n * 60_000).toISOString();

/** A store that records what the wiring asks of it; `pull` scripts what the Gmail adapter does. */
function fakeWiring(src: { verifiedAt: string | null; verifiedUntil: string | null; lastError: string | null; reauthRequired: boolean; leaseUntil: string | null } | null, opts: { adapter?: "ok" | "reconnect" | "throw"; env?: Record<string, string> } = {}) {
  const calls: string[] = [];
  let lease: { owner: string; until: number } | null = src?.leaseUntil ? { owner: "other", until: Date.parse(src.leaseUntil) } : null;
  const state = { src: src ? { ...src } : null, failures: [] as string[] };
  const store = {
    loadEnrollment: async () => { calls.push("enrollment"); return [{ accountId: ACC, email: "u@ing.example", retentionDays: 30, openHoldDays: 90 }]; },
    sourceState: async () => ({ ...(state.src ?? { verifiedAt: null, verifiedUntil: null, lastError: null, reauthRequired: false }), leaseUntil: lease && lease.until > NOW ? new Date(lease.until).toISOString() : null }),
    claimIngest: async (_a: string, owner: string, seconds: number) => { calls.push("claim"); if (lease && lease.until > NOW && lease.owner !== owner) return false; lease = { owner, until: NOW + seconds * 1000 }; return true; },
    releaseIngest: async (_a: string, owner: string, backoff: number) => { calls.push(`release:${backoff}`); if (lease?.owner === owner) lease = backoff ? { owner, until: NOW + backoff * 1000 } : null; },
    recordSourceFailure: async (_a: string, code: string, reauth: boolean) => { calls.push(`failure:${code}`); state.failures.push(code); state.src = { ...(state.src ?? { verifiedAt: null, verifiedUntil: null, lastError: null, reauthRequired: false, leaseUntil: null }), verifiedUntil: new Date(NOW).toISOString(), lastError: code, reauthRequired: reauth }; },
    spentTodayUsd: async () => 0,
    loadUserState: async () => { calls.push("load"); throw new Error("the run is not under test here"); },
  };
  const w: IngestWiring = {
    env: opts.env ?? {},
    tx: async (_u, fn) => fn(store as never),
    adapter: async () => {
      calls.push("adapter");
      if (opts.adapter === "reconnect") { const e = new Error("reconnect"); e.name = "ReconnectRequiredError"; throw e; }
      if (opts.adapter === "throw") throw new Error("vault down");
      return {} as never; // a run would start here; loadUserState above stops it, so the failure path is exercised
    },
    model: async () => null,
    now: () => NOW,
  };
  return { w, calls, state, lease: () => lease };
}

describe("request-triggered refresh: when a run starts", () => {
  it("a source verified 6 minutes ago starts one background run and reads checking; a burst starts no second run", async () => {
    const f = fakeWiring({ verifiedAt: min(6), verifiedUntil: min(-14), lastError: null, reauthRequired: false, leaseUntil: null });
    const a = await syncStatusAndMaybeRefresh(USER, f.w);
    const b = await syncStatusAndMaybeRefresh(USER, f.w);
    assert.deepEqual([a.state, b.state], ["checking", "checking"]);
    await awaitInflightForTests();
    assert.equal(f.calls.filter((c) => c === "claim").length, 1, "one run for the burst");
  });

  it("a source verified 2 minutes ago is fresh: idle, nothing starts", async () => {
    const f = fakeWiring({ verifiedAt: min(2), verifiedUntil: min(-18), lastError: null, reauthRequired: false, leaseUntil: null });
    const s = await syncStatusAndMaybeRefresh(USER, f.w);
    assert.deepEqual([s.state, s.checkedAt], ["idle", min(2)]);
    await awaitInflightForTests();
    assert.ok(!f.calls.includes("claim"));
  });

  it("a lease held by another task reads checking and starts nothing here", async () => {
    const f = fakeWiring({ verifiedAt: min(30), verifiedUntil: min(10), lastError: null, reauthRequired: false, leaseUntil: min(-5) });
    assert.equal((await syncStatusAndMaybeRefresh(USER, f.w)).state, "checking");
    await awaitInflightForTests();
    assert.ok(!f.calls.includes("claim"));
  });

  it("never checked: a run starts; with the trigger off (XAVIOUR_VNEXT_INGEST=off) nothing starts and the canvas is served", async () => {
    const off = fakeWiring(null, { env: { XAVIOUR_VNEXT_INGEST: "off" } });
    assert.equal((await syncStatusAndMaybeRefresh(USER, off.w)).state, "idle");
    await awaitInflightForTests();
    assert.ok(!off.calls.includes("claim"));
    const on = fakeWiring(null);
    assert.equal((await syncStatusAndMaybeRefresh(USER, on.w)).state, "checking");
    await awaitInflightForTests();
    assert.ok(on.calls.includes("claim"));
  });
});

describe("request-triggered refresh: what failures read as", () => {
  it("reconnect required (invalid_grant at the broker) ends freshness, flags the source and reads reconnect; the lease backs off", async () => {
    const f = fakeWiring({ verifiedAt: min(30), verifiedUntil: min(10), lastError: null, reauthRequired: false, leaseUntil: null }, { adapter: "reconnect" });
    const r = await runIngest(USER, { accountId: ACC, email: "u@ing.example" }, f.w);
    assert.equal(r, null);
    assert.deepEqual(f.state.failures, ["reauth_required"]);
    assert.ok(f.lease() && f.lease()!.until > NOW, "a backoff keeps the next read from retrying at once");
    assert.equal((await syncStatusAndMaybeRefresh(USER, f.w)).state, "reconnect", "reconnect outranks the backoff: the user is told at once, and no run is hammered");
    assert.equal(f.calls.filter((c) => c === "claim").length, 1, "no second run while the backoff lease stands");
    f.lease()!.until = NOW - 1;
    const after = await syncStatusAndMaybeRefresh(USER, { ...f.w, env: { XAVIOUR_VNEXT_INGEST: "off" } });
    assert.deepEqual([after.state, after.lastError, after.checkedAt], ["reconnect", "reauth_required", min(30)], "freshness was never renewed");
  });

  it("a run that fails before persisting reads degraded, keeps verifiedAt, and backs off", async () => {
    const f = fakeWiring({ verifiedAt: min(30), verifiedUntil: min(10), lastError: null, reauthRequired: false, leaseUntil: null }, { adapter: "throw" });
    await runIngest(USER, { accountId: ACC, email: "u@ing.example" }, f.w);
    assert.deepEqual(f.state.failures, ["no_connection"]);
    assert.ok(f.calls.some((c) => c === "release:60"), "released with a 60 s backoff");
    f.lease()!.until = NOW - 1;
    const s = await syncStatusAndMaybeRefresh(USER, { ...f.w, env: { XAVIOUR_VNEXT_INGEST: "off" } });
    assert.deepEqual([s.state, s.checkedAt], ["degraded", min(30)]);
  });

  it("never checked AND failed: the header says so (firstRead + the code), never 'checking' forever; Retry forces a run once the backoff passes", async () => {
    const f = fakeWiring(null, { adapter: "reconnect" });
    const first = await syncStatusAndMaybeRefresh(USER, f.w);
    assert.deepEqual([first.state, first.firstRead, first.checkedAt], ["checking", true, null]);
    assert.ok(first.since, "a run in flight is dated");
    await awaitInflightForTests();
    const after = await syncStatusAndMaybeRefresh(USER, f.w);
    assert.deepEqual([after.state, after.firstRead, after.lastError, after.checkedAt], ["reconnect", true, "reauth_required", null], "a cold mailbox that needs the user reads reconnect, not checking");
    f.lease()!.until = NOW - 1;
    const g = fakeWiring({ verifiedAt: min(2), verifiedUntil: min(-18), lastError: null, reauthRequired: false, leaseUntil: null });
    assert.equal((await syncStatusAndMaybeRefresh(USER, g.w)).state, "idle", "fresh: nothing starts");
    assert.equal((await syncStatusAndMaybeRefresh(USER, g.w, { force: true })).state, "checking", "force shortens freshness");
    await awaitInflightForTests();
    assert.equal(g.calls.filter((c) => c === "claim").length, 1);
    const h = fakeWiring({ verifiedAt: new Date(NOW - 30_000).toISOString(), verifiedUntil: min(-19), lastError: null, reauthRequired: false, leaseUntil: null });
    assert.equal((await syncStatusAndMaybeRefresh(USER, h.w, { force: true })).state, "idle", "read 30 s ago: Retry does not spend another run");
    await awaitInflightForTests();
    assert.ok(!h.calls.includes("claim"));
  });

  it("no enrolment, or the trigger off on a cold mailbox, is named for the canvas instead of an endless first read", async () => {
    const none = fakeWiring(null);
    (none.w as { tx: unknown }).tx = async (_u: unknown, fn: (s: unknown) => unknown) => fn({ loadEnrollment: async () => [] });
    const a = await syncStatusAndMaybeRefresh(USER, none.w);
    assert.deepEqual([a.state, a.lastError, a.firstRead], ["idle", "not_enrolled", true]);
    const off = fakeWiring(null, { env: { XAVIOUR_VNEXT_INGEST: "off" } });
    const b = await syncStatusAndMaybeRefresh(USER, off.w);
    assert.deepEqual([b.state, b.lastError, b.firstRead], ["idle", "ingest_off", true]);
  });

  it("a store that cannot be read never throws into the page: degraded", async () => {
    const w: IngestWiring = { env: {}, tx: async () => { throw new Error("db down"); }, adapter: async () => ({} as never), model: async () => null, now: () => NOW };
    const s = await syncStatusAndMaybeRefresh(USER, w);
    assert.deepEqual([s.state, s.lastError], ["degraded", "status_unavailable"]);
  });
});

describe("release 113: the first Brief starts when the user agrees", () => {
  it("starts a run at once, even seconds after the last read (the 60-second floor does not apply)", async () => {
    const f = fakeWiring({ verifiedAt: min(0.2), verifiedUntil: min(-19), lastError: null, reauthRequired: false, leaseUntil: null });
    assert.equal((await syncStatusAndMaybeRefresh(USER, f.w, { force: true })).state, "idle", "an ordinary forced sync is refused this soon");
    await startBriefFirst(USER, f.w);
    await awaitInflightForTests();
    assert.equal(f.calls.filter((c) => c === "claim").length, 1, "one run, under the lease");
  });

  it("waits for a run that is already going, then starts its own: never two at once; agreeing twice starts one chain", async () => {
    const f = fakeWiring({ verifiedAt: min(6), verifiedUntil: min(-14), lastError: null, reauthRequired: false, leaseUntil: null });
    // The run started at sign-in finds a quiet mailbox ("unchanged"), so it ends well and holds no backoff.
    const quiet: IngestWiring = { ...f.w, adapter: async () => { f.calls.push("adapter"); return { mailChangedSince: async () => { await new Promise((ok) => setTimeout(ok, 10)); return false; } } as never; },
      tx: async (u, fn) => f.w.tx(u, (s) => fn({ ...(s as object), sourceState: async () => ({ ...(await (s as unknown as { sourceState(): Promise<object> }).sourceState()), historyId: "h1", backfillComplete: true }), renewIfUnchanged: async () => true } as never)) };
    assert.equal((await syncStatusAndMaybeRefresh(USER, quiet)).state, "checking");
    await startBriefFirst(USER, quiet);
    await startBriefFirst(USER, quiet);   // a second "I agree" (or a second tab)
    assert.equal(f.calls.filter((c) => c === "claim").length, 1, "nothing second while the first is going");
    for (let i = 0; i < 8; i++) { await awaitInflightForTests(); await new Promise((ok) => setTimeout(ok, 5)); }
    assert.equal(f.calls.filter((c) => c === "claim").length, 2, "its own run follows the first, once");
    const order = f.calls.filter((c) => c === "claim" || c.startsWith("release"));
    assert.deepEqual(order.map((c) => c.split(":")[0]), ["claim", "release", "claim", "release"], "the first is released before the second claims");
    assert.ok(f.calls.includes("load"), "the first-Brief run does not stop at the quiet check: it goes on to read");
  });

  it("does not start on top of a run that just failed (its backoff stands)", async () => {
    const f = fakeWiring({ verifiedAt: min(6), verifiedUntil: min(-14), lastError: null, reauthRequired: false, leaseUntil: null });
    assert.equal((await syncStatusAndMaybeRefresh(USER, f.w)).state, "checking");   // this run fails at load
    await startBriefFirst(USER, f.w);
    for (let i = 0; i < 6; i++) { await awaitInflightForTests(); await new Promise((ok) => setTimeout(ok, 5)); }
    assert.equal(f.calls.filter((c) => c === "claim").length, 1);
    await startBriefFirst(USER, { ...f.w, tx: f.w.tx });   // and the chain was let go: a later agreement can start again
    await awaitInflightForTests();
  });

  it("a failed batch is not followed by the next; a lease held elsewhere and the trigger switched off start nothing; never throws", async () => {
    const f = fakeWiring({ verifiedAt: min(1), verifiedUntil: min(-19), lastError: null, reauthRequired: false, leaseUntil: null });
    await startBriefFirst(USER, f.w, [8, 17]);
    for (let i = 0; i < 4; i++) { await awaitInflightForTests(); await new Promise((ok) => setTimeout(ok, 5)); }
    assert.equal(f.calls.filter((c) => c === "claim").length, 1, "the run failed (nothing read): no second batch");
    const leased = fakeWiring({ verifiedAt: min(30), verifiedUntil: min(10), lastError: null, reauthRequired: false, leaseUntil: min(-5) });
    await startBriefFirst(USER, leased.w);
    await awaitInflightForTests();
    assert.ok(!leased.calls.includes("adapter"), "another task holds the lease: no run here");
    const off = fakeWiring(null, { env: { XAVIOUR_VNEXT_INGEST: "off" } });
    await startBriefFirst(USER, off.w);
    assert.ok(!off.calls.includes("claim"));
    await startBriefFirst(USER, { ...f.w, tx: async () => { throw new Error("db away"); } });
  });
});
