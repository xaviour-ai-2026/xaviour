import type {
  ActivityEvent,
  AskExchange,
  AskPeek,
  CalendarDay,
  Correction,
  Decision,
  DecisionDetail,
  DraftState,
  Person,
  ReviewDetail,
  ReviewItem,
  Signal,
  SignalDetail,
  TidyHistoryEntry,
  TidyPlan,
  TidyJob,
  TodaySummary,
  UserProfile,
  WaitingItem,
} from "@xaviour/core/schemas";

/**
 * How the provider's data is doing right now (2026-09-22). Components read it
 * to tell "no data yet" from "the mailbox is empty" and to explain failures:
 *   phase   loading   — first request in flight
 *           cold      — server is reading the mailbox for the first time (polling)
 *           syncing   — data shown is real; a refresh runs in the background (polling)
 *           ready     — data is current
 *           failed    — the last sync failed; server retries after a back-off (polling)
 *           error     — the request itself failed (network / 5xx / timeout); retrying
 *           reconnect — Google authorisation is gone; the user must reconnect
 *   retryInMs — when the next automatic attempt is due (error / failed / polling)
 */
export interface LoadStatus {
  phase: "loading" | "cold" | "syncing" | "ready" | "failed" | "error" | "reconnect";
  retryInMs: number | null;
  /** Content-free reason for error/failed phases, safe to show. */
  reason: string | null;
}

/**
 * The API contract. Phase 3 implements this against the real backend without
 * changing a single component. All UI reads go through this interface only.
 *
 * Mutations model the product guardrails: they record proposals/decisions and
 * return the updated state — nothing here sends mail or takes an irreversible
 * action (that is the approval executor's job, later phases).
 */
export interface DataProvider {
  getUser(): Promise<UserProfile>;

  getTodaySummary(): Promise<TodaySummary>;

  getDecisions(): Promise<Decision[]>;
  /** Decide with the recommended action or an alternative key. */
  decideDecision(decisionId: string, withKey: string): Promise<Decision>;
  /** "Decide later" — moves the decision to the back of the queue. */
  deferDecision(decisionId: string): Promise<Decision>;
  /** v7 undo toast — reverses the last decision on a card. */
  undoDecision(decisionId: string): Promise<Decision>;
  /** Focus view: thread + original fetched on demand (Today v7). */
  getDecisionDetail(decisionId: string): Promise<DecisionDetail>;
  /** Drafting MVP — prepare (on demand, cached) / revise / edit a reply. Never sends. */
  prepareDraft(decisionId: string): Promise<DraftState>;
  reviseDraft(decisionId: string, instruction: string): Promise<DraftState>;
  editDraft(decisionId: string, body: string): Promise<DraftState>;

  getWaitingItems(): Promise<WaitingItem[]>;
  sendNudge(waitingId: string): Promise<WaitingItem>;
  escalate(waitingId: string): Promise<WaitingItem>;

  getReviewItems(): Promise<ReviewItem[]>;
  /** Answering records a Correction — corrections persist and train behaviour. */
  answerReview(reviewId: string, choiceKey: string): Promise<ReviewItem>;
  /**
   * The explicit SECOND confirmation ("Handle messages like this the same way
   * next time? → Yes, learn this"). Only this may create/update a durable rule.
   */
  learnFromReview(reviewId: string, choiceKey: string): Promise<{ learned: boolean; ruleId?: string }>;
  /** Richer context for an opened Review card (bounded, on demand). */
  getReviewDetail(reviewId: string): Promise<ReviewDetail>;
  getCorrections(): Promise<Correction[]>;

  getPeople(): Promise<Person[]>;
  /** Retrieval-first People: match person / company / email / domain across the whole history. */
  searchPeople(query: string): Promise<Person[]>;

  getActivity(): Promise<ActivityEvent[]>;
  undoActivity(activityId: string): Promise<ActivityEvent>;

  getTidyPlan(): Promise<TidyPlan>;
  /** Toggle one plan row done/undone (user adjusting the plan). */
  toggleTidyItem(tidyId: string): Promise<TidyPlan>;
  /** "Let Xaviour tidy this" — marks all safe rows done. */
  tidyAllSafe(): Promise<TidyPlan>;
  /** Tidy V2: ONE approval → background job. Status is polled only while a job is active. */
  tidyStartJob(): Promise<TidyJob>;
  getTidyJob(): Promise<TidyJob | null>;
  tidyUndoJob(jobId: string): Promise<TidyJob>;
  /** "Keep my inbox tidy" — the standing decision for NEW safe noise. */
  tidySetContinuous(on: boolean): Promise<{ continuousTidy: boolean }>;
  /** Drop cached reads so the next query re-reads the server (after a clean-up finishes). */
  invalidate(): void;
  /** Per-batch undo from history (still valid; the job undo uses the same engine inverse). */
  tidyUndo(auditId: string): Promise<TidyHistoryEntry>;
  getTidyHistory(): Promise<TidyHistoryEntry[]>;

  getSignals(): Promise<Signal[]>;
  /** Quick Glance: fetch the original source on demand (never ingested). */
  getSignalDetail(signalId: string): Promise<SignalDetail>;
  /**
   * Class 1 data: returns the OTP code transiently. Callers keep it in
   * component memory only — never in a store, prop chain, or log.
   */
  revealOtpCode(signalId: string): Promise<string>;

  /**
   * Class 1 data, generalised (2026-09-07): the protected value of ANY signal that declares one via
   * `sensitive` (a sign-in code carried by an OTP or a security alert). Same rules as revealOtpCode,
   * which is now one case of it: transient, component memory only, never stored or logged.
   */
  revealSignalValue(signalId: string): Promise<string>;

  getCalendarDay(): Promise<CalendarDay>;

  /** Ask Xaviour. `conversationId` keeps short follow-ups ("make it shorter") bound to one conversation. */
  ask(userText: string, conversationId?: string): Promise<AskExchange>;
  /** The user tapped a confirmable action under an answer — the tap is the confirmation. */
  askConfirm(conversationId: string, exchangeId: string, actionKey: string): Promise<AskExchange>;
  /** History rail: restore an earlier turn's context. */
  askRestore(conversationId: string, exchangeId: string): Promise<AskExchange>;
  /** Object card tap: bounded quick context for an object (it becomes the active object). */
  askOpen(conversationId: string, kind: string, id: string): Promise<AskExchange>;
  /** Quick Peek: bounded detail for an object card without a new turn; `reveal` unmasks codes explicitly. */
  askPeek(conversationId: string, kind: string, id: string, reveal?: boolean): Promise<AskPeek>;

  /** Notifies listeners after any mutation so views can re-read. */
  subscribe(listener: () => void): () => void;

  /** Synchronous read of the data lifecycle; changes are announced through `subscribe`. */
  getLoadStatus(): LoadStatus;
  /** Ask for a fresh read now (retry after an error, or refresh after a background sync). */
  refresh(): Promise<void>;
}
