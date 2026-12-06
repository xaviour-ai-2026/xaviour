/**
 * A Review verdict never pretends to succeed (2026-09-06): a 409 stale_review
 * from the server rejects with StaleReviewError, drops the cached snapshot so
 * the list refreshes, and leaves the snapshot's review state untouched; any
 * other failure rejects plainly. Only a 2xx patches the cache.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LiveDataProvider } from "./LiveDataProvider";
import { isStaleReview } from "../errors";

type Snap = { review: { reviewId: string; state: string }[] };
function provider(responses: Array<{ status: number; body: unknown }>) {
  const calls: string[] = [];
  const g = globalThis as { fetch: typeof fetch };
  g.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push(init?.method ?? "GET");
    const next = responses.shift() ?? { status: 200, body: { review: [{ reviewId: "pend-x", state: "open" }] } };
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { p: new LiveDataProvider(), calls, snap: (pv: LiveDataProvider) => (pv as unknown as { snapshot: Snap | null }).snapshot };
}

describe("stale Review verdicts (LiveDataProvider)", () => {
  it("409 stale_review → StaleReviewError, snapshot invalidated, no optimistic patch", async () => {
    const { p, snap } = provider([{ status: 200, body: { review: [{ reviewId: "pend-x", state: "open" }] } }, { status: 409, body: { error: "stale_review", message: "…" } }]);
    let notified = 0; p.subscribe(() => { notified++; });
    assert.equal((await p.getReviewItems()).length, 1);
    await assert.rejects(p.answerReview("pend-x", "keep_inbox"), (e: unknown) => isStaleReview(e));
    assert.equal(snap(p), null, "cached snapshot dropped so the list reloads");
    assert.equal(notified, 2, "one for the load status (loading → ready), one for the invalidation");
  });
  it("500 → plain failure, cached review state untouched", async () => {
    const { p, snap } = provider([{ status: 200, body: { review: [{ reviewId: "pend-x", state: "open" }] } }, { status: 500, body: { error: "internal_error" } }]);
    await p.getReviewItems();
    await assert.rejects(p.answerReview("pend-x", "keep_inbox"), (e: unknown) => e instanceof Error && !isStaleReview(e));
    assert.equal(snap(p)!.review[0]!.state, "open");
  });
  it("2xx → the answered item is patched into the cache", async () => {
    const { p, snap } = provider([{ status: 200, body: { review: [{ reviewId: "pend-x", state: "open" }] } }, { status: 200, body: { reviewId: "pend-x", state: "answered" } }]);
    await p.getReviewItems();
    await p.answerReview("pend-x", "keep_inbox");
    assert.equal(snap(p)!.review[0]!.state, "answered");
  });
});
