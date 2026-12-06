/**
 * Review verdict errors (2026-09-06). The server snapshot is rebuilt every
 * sync (5-min TTL, day rollover, forced refresh) while the client keeps the
 * Review list it loaded; a verdict on a card the new snapshot no longer holds
 * used to surface as a generic 500 and a card pinned on "Saving…". It is a
 * STALE card, not a fault: a dedicated error class lets the route answer 409
 * with a fixed body and the client refresh its list.
 */
export class StaleReviewError extends Error {
  constructor(reviewId: string) {
    super(`review item ${reviewId.slice(0, 40)} is no longer in the snapshot`);
    this.name = "StaleReviewError";
  }
}

/** Fixed, content-free body for a stale verdict — the client keys on `error`. */
export const STALE_REVIEW_BODY = { error: "stale_review", message: "That card was already handled or refreshed. Your Review list will reload." } as const;
