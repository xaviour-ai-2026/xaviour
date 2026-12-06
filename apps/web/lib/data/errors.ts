/** Client-side error classes for /api/data responses the UI must handle differently from a generic failure. */
// Relative import: node tests (staleVerdict.test.ts) load this module without the "@/" alias.
import { dict, type Dict } from "../i18n";

/** 409 stale_review: the card the user answered no longer exists on the server (snapshot rebuilt). */
export class StaleReviewError extends Error {
  constructor(t: Dict = dict("en")) {
    super(t.shell.errors.staleReview);
    this.name = "StaleReviewError";
  }
}

export const isStaleReview = (e: unknown): boolean => e instanceof Error && e.name === "StaleReviewError";
