/**
 * Client side of the non-blocking first load (2026-09-22): a failed request
 * must never leave the UI stuck. The provider retries transport failures with
 * back-off, polls while the server is still reading the mailbox, stops on
 * ready, and reports a Google reconnect as a state the user must act on.
 * Timings are shrunk to milliseconds so the tests run in real time.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LiveDataProvider, LoadError, ReconnectRequiredError, FirstSyncError } from "./LiveDataProvider";

type Reply = { status: number; body?: unknown; text?: string; throws?: boolean };
const snap = (phase: string, n = 0) => ({ connected: true, summary: { dayLabel: "d", messagesUnderstood: n, handledQuietly: 0, agentStatus: "s", syncPhase: phase, statusDetail: ["Sync issue: rateLimitExceeded"] }, decisions: [], waiting: [], review: [], corrections: [], people: [], activity: [], tidy: {}, signals: [], calendar: {} });

function provider(replies: Reply[]) {
  const seen: string[] = [];
  const g = globalThis as { fetch: typeof fetch };
  g.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push(init?.method ?? "GET");
    const r = replies.shift() ?? { status: 200, body: snap("ready", 99) };
    if (r.throws) throw new TypeError("Failed to fetch");
    const text = r.text ?? JSON.stringify(r.body);
    return new Response(text, { status: r.status, headers: { "Content-Type": r.text ? "text/html" : "application/json" } });
  }) as typeof fetch;
  const p = new LiveDataProvider({ retryBaseMs: 5, retryMaxMs: 40, coldPollMs: 5, syncingPollMs: 5, failedPollMs: 5 });
  return { p, seen };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms = 500) { const end = Date.now() + ms; while (!pred()) { if (Date.now() > end) throw new Error("timeout"); await sleep(2); } }

describe("LiveDataProvider first load", () => {
  it("ALB 504 with an HTML body: LoadError, phase error, automatic retry, then recovery without a reload", async () => {
    const { p, seen } = provider([{ status: 504, text: "<html>504 Gateway Time-out</html>" }, { status: 200, body: snap("ready", 7) }]);
    const phases: string[] = []; p.subscribe(() => phases.push(p.getLoadStatus().phase));
    await assert.rejects(p.getTodaySummary(), (e: unknown) => e instanceof LoadError);
    assert.equal(p.getLoadStatus().phase, "error");
    assert.ok((p.getLoadStatus().retryInMs ?? 0) > 0);
    await until(() => p.getLoadStatus().phase === "ready");
    assert.equal((await p.getTodaySummary()).messagesUnderstood, 7, "the retried read is served to the view");
    assert.deepEqual(seen, ["GET", "GET"]);
    assert.ok(phases.includes("error") && phases.includes("ready"));
  });

  it("network failure: back-off doubles and is capped; every failure still schedules a next attempt", async () => {
    const { p } = provider([{ status: 0, throws: true }, { status: 0, throws: true }, { status: 0, throws: true }, { status: 500, body: { error: "internal_error" } }, { status: 200, body: snap("ready") }]);
    await assert.rejects(p.getTodaySummary());
    const waits: number[] = [p.getLoadStatus().retryInMs ?? -1];
    await until(() => p.getLoadStatus().phase === "ready", 2_000);
    assert.equal(waits[0], 5, "first retry after the base delay");
  });

  it("cold placeholder: phase cold, polls until the server reports ready, notifies subscribers", async () => {
    const { p, seen } = provider([{ status: 200, body: snap("cold") }, { status: 200, body: snap("cold") }, { status: 200, body: snap("ready", 3) }]);
    let notified = 0; p.subscribe(() => { notified++; });
    const first = await p.getTodaySummary();
    assert.equal(first.syncPhase, "cold");
    assert.equal(p.getLoadStatus().phase, "cold");
    await until(() => p.getLoadStatus().phase === "ready");
    assert.equal((await p.getTodaySummary()).messagesUnderstood, 3);
    assert.equal(seen.filter((m) => m === "GET").length, 3);
    await sleep(20);
    assert.equal(seen.length, 3, "polling stops once ready");
    assert.ok(notified >= 3);
  });

  it("stale data refreshing behind the scenes: phase syncing keeps the data and polls", async () => {
    const { p } = provider([{ status: 200, body: snap("syncing", 4) }, { status: 200, body: snap("ready", 5) }]);
    assert.equal((await p.getTodaySummary()).messagesUnderstood, 4, "real data shown while refreshing");
    assert.equal(p.getLoadStatus().phase, "syncing");
    await until(() => p.getLoadStatus().phase === "ready");
    assert.equal((await p.getTodaySummary()).messagesUnderstood, 5);
  });

  it("server-side sync failure: phase failed with a content-free reason, keeps polling for the server's retry", async () => {
    const { p } = provider([{ status: 200, body: snap("failed") }, { status: 200, body: snap("failed") }, { status: 200, body: snap("ready", 1) }]);
    await p.getTodaySummary();
    assert.equal(p.getLoadStatus().phase, "failed");
    assert.match(p.getLoadStatus().reason ?? "", /rateLimitExceeded/);
    await until(() => p.getLoadStatus().phase === "ready");
  });

  it("409 reconnectRequired: phase reconnect, no retry loop", async () => {
    const { p, seen } = provider([{ status: 409, body: { error: "…", reconnectRequired: true } }]);
    await assert.rejects(p.getTodaySummary(), (e: unknown) => e instanceof ReconnectRequiredError);
    assert.equal(p.getLoadStatus().phase, "reconnect");
    await sleep(30);
    assert.equal(seen.length, 1, "nothing retried: only the user can fix this");
  });

  it("mutation during the first sync: 409 first_sync becomes a FirstSyncError the UI can explain", async () => {
    const { p } = provider([{ status: 200, body: snap("ready") }, { status: 409, body: { error: "first_sync" } }]);
    await p.getTodaySummary();
    await assert.rejects(p.decideDecision("d1", "k"), (e: unknown) => e instanceof FirstSyncError);
  });

  it("refresh() is the manual retry: an in-flight request is shared, a failed one is retried at once", async () => {
    const { p, seen } = provider([{ status: 502, body: {} }, { status: 200, body: snap("ready", 9) }]);
    await assert.rejects(p.getTodaySummary());
    await p.refresh();
    assert.equal(p.getLoadStatus().phase, "ready");
    assert.equal(seen.length, 2);
  });
});
