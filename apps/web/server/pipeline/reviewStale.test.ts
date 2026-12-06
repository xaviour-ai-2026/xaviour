/**
 * Stale Review card (2026-09-06): a verdict on a card the current snapshot no
 * longer holds is a StaleReviewError (→ 409 stale_review), never a generic
 * 500 — so the client can drop the card and refresh instead of hanging.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AuthenticatedUser } from "../identity";
import { _setSnapshotForTests, answerReview, getSnapshot, learnFromReview } from "./store";
import { STALE_REVIEW_BODY, StaleReviewError } from "./reviewErrors";

process.env.XAVIOUR_STATE = "json"; // no Postgres: the env loads from the (absent) legacy cache — empty state
const user: AuthenticatedUser = { tenantId: "t-stale", userId: "u-stale", sessionId: "s" };

describe("stale review verdicts", () => {
  it("answerReview / learnFromReview on a card the snapshot no longer holds throw StaleReviewError, not a generic Error", async () => {
    // A snapshot whose Review list no longer holds the card — exactly what a rebuilt snapshot can look like.
    _setSnapshotForTests(user, await getSnapshot(user, null));
    assert.throws(() => answerReview(user, "pend-gone", "auto_file"), (e: unknown) => e instanceof StaleReviewError && e.name === "StaleReviewError");
    assert.throws(() => learnFromReview(user, "r-gone", "needs_me"), (e: unknown) => e instanceof StaleReviewError);
  });

  it("the stale body is fixed and content-free (no message ids, no mail content)", () => {
    assert.equal(STALE_REVIEW_BODY.error, "stale_review");
    assert.ok(!JSON.stringify(STALE_REVIEW_BODY).includes("pend-"));
    const err = new StaleReviewError("pend-abc123");
    assert.ok(err.message.includes("no longer in the snapshot"));
  });
});
