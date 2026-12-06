/**
 * DataProvider implementation over the local API (/api/data). Real Gmail data,
 * same contract, zero component changes. Reads come from one cached snapshot;
 * mutations POST and patch the cache, then notify subscribers (same immutable
 * discipline as MockDataProvider — fresh refs or the UI freezes).
 */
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
import type { DataProvider, LoadStatus } from "../provider";
import { StaleReviewError } from "../errors";

interface Snapshot {
  connected: boolean;
  user: UserProfile;
  summary: TodaySummary;
  decisions: Decision[];
  waiting: WaitingItem[];
  review: ReviewItem[];
  corrections: Correction[];
  people: Person[];
  activity: ActivityEvent[];
  tidy: TidyPlan;
  signals: Signal[];
  calendar: CalendarDay;
}

/** Timings are injectable so the retry/poll behaviour is unit-testable without real waits. */
export interface LiveTimings {
  /** First retry delay after a failed request; doubles up to `retryMaxMs`. */
  retryBaseMs: number;
  retryMaxMs: number;
  /** Poll interval while the server is still reading the mailbox for the first time. */
  coldPollMs: number;
  /** Poll interval while a background refresh runs behind real data. */
  syncingPollMs: number;
  /** Poll interval after a server-side sync failure (the server itself cools down for 60 s). */
  failedPollMs: number;
}
const DEFAULT_TIMINGS: LiveTimings = { retryBaseMs: 2_000, retryMaxMs: 30_000, coldPollMs: 4_000, syncingPollMs: 8_000, failedPollMs: 20_000 };

/** The request itself failed (network, 5xx, ALB timeout, non-JSON body). Retried automatically. */
export class LoadError extends Error {
  constructor(message: string) { super(message); this.name = "LoadError"; }
}
/** 409 reconnectRequired: Google authorisation is gone; only the user can fix it. Not retried. */
export class ReconnectRequiredError extends Error {
  constructor() { super("Your Google connection needs to be re-authorized."); this.name = "ReconnectRequiredError"; }
}
/** 409 first_sync: the server is still reading the mailbox; the mutation cannot run yet. */
export class FirstSyncError extends Error {
  constructor() { super("Xaviour is still reading your mailbox — try again in a moment."); this.name = "FirstSyncError"; }
}

export class LiveDataProvider implements DataProvider {
  private snapshot: Snapshot | null = null;
  private loading: Promise<Snapshot> | null = null;
  private listeners = new Set<() => void>();
  private status: LoadStatus = { phase: "loading", retryInMs: null, reason: null };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private readonly timings: LiveTimings;

  constructor(timings: Partial<LiveTimings> = {}) {
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
  }

  getLoadStatus(): LoadStatus {
    return this.status;
  }

  /**
   * Retry now (after an error) or refresh now (after a background sync). Never
   * throws: the outcome is reported through `getLoadStatus` and `subscribe`.
   */
  async refresh(): Promise<void> {
    this.clearTimer();
    try { await this.fetchSnapshot(); } catch { /* status already updated */ }
  }

  private setStatus(next: LoadStatus): void {
    this.status = next;
    this.notify();
  }

  private clearTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  private schedule(ms: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => { this.timer = null; void this.refresh(); }, ms);
    // Node only (tests): a pending poll must never keep a process alive. No-op in browsers.
    (this.timer as { unref?: () => void }).unref?.();
  }

  /**
   * One GET of /api/data, shared by first load, retries and polls. The three
   * outcomes the UI must tell apart: a real snapshot (phase from the server),
   * a Google reconnect (stop, the user must act), or a transport failure
   * (schedule a retry with back-off, keep whatever we already had). A request
   * that fails NEVER leaves the provider without a next step.
   */
  private async fetchSnapshot(): Promise<Snapshot> {
    if (this.loading) return this.loading;
    this.loading = (async () => {
      let res: Response;
      try {
        res = await fetch("/api/data");
      } catch (e) {
        throw new LoadError(e instanceof Error ? e.message : "network error");
      }
      if (res.status === 409) {
        const body = (await res.json().catch(() => null)) as { reconnectRequired?: boolean } | null;
        if (body?.reconnectRequired) throw new ReconnectRequiredError();
      }
      if (!res.ok) throw new LoadError(`HTTP ${res.status}`);
      let body: unknown;
      try { body = await res.json(); } catch { throw new LoadError("unreadable response"); }
      if (!body || typeof body !== "object") throw new LoadError("unexpected response");
      return body as Snapshot;
    })()
      .then((s) => {
        this.failures = 0;
        this.snapshot = s;
        this.applyServerPhase(s);
        return s;
      })
      .catch((e: unknown) => {
        if (e instanceof ReconnectRequiredError) {
          this.setStatus({ phase: "reconnect", retryInMs: null, reason: e.message });
          throw e;
        }
        this.failures += 1;
        const wait = Math.min(this.timings.retryMaxMs, this.timings.retryBaseMs * 2 ** (this.failures - 1));
        this.setStatus({ phase: "error", retryInMs: wait, reason: e instanceof Error ? e.message : "request failed" });
        this.schedule(wait);
        throw e instanceof LoadError ? e : new LoadError(String(e));
      })
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }

  /** Map the server's syncPhase to the client status and keep polling while the server is still working. */
  private applyServerPhase(s: Snapshot): void {
    const phase = s.summary?.syncPhase ?? "ready";
    const reason = phase === "failed" ? (s.summary?.statusDetail?.[0] ?? "Sync failed") : null;
    const next = phase === "cold" ? this.timings.coldPollMs : phase === "syncing" ? this.timings.syncingPollMs : phase === "failed" ? this.timings.failedPollMs : null;
    this.setStatus({ phase, retryInMs: next, reason });
    if (next !== null) this.schedule(next);
    else this.clearTimer();
  }

  private async load(): Promise<Snapshot> {
    if (this.snapshot) return this.snapshot;
    return this.fetchSnapshot();
  }

  /**
   * A 409 stale_review means the server snapshot moved on without this card:
   * drop the cached snapshot so every space re-reads, and throw the typed error
   * the Review UI handles gracefully (never a card stuck on "Saving…").
   */
  private async failed(method: string, res: Response): Promise<never> {
    if (res.status === 409) {
      const body = (await res.json().catch(() => null)) as { error?: string; reconnectRequired?: boolean } | null;
      if (body?.error === "stale_review") { this.snapshot = null; this.notify(); throw new StaleReviewError(); }
      if (body?.error === "first_sync") throw new FirstSyncError();
      if (body?.reconnectRequired) { this.setStatus({ phase: "reconnect", retryInMs: null, reason: "Your Google connection needs to be re-authorized." }); throw new ReconnectRequiredError(); }
    }
    throw new Error(`${method} failed (${res.status})`);
  }

  /** POST a contract mutation; merge the result back via `patch`. */
  private async mutate<T>(method: string, args: string[], patch: (s: Snapshot, result: T) => Snapshot): Promise<T> {
    const res = await fetch("/api/data", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method, args }),
    });
    if (!res.ok) await this.failed(method, res);
    const result = (await res.json()) as T;
    if (this.snapshot) {
      this.snapshot = patch(this.snapshot, result);
      this.notify();
    }
    return result;
  }

  private notify() {
    for (const l of this.listeners) l();
  }

  async getUser() {
    return (await this.load()).user;
  }
  async getTodaySummary() {
    return (await this.load()).summary;
  }
  async getDecisions() {
    return (await this.load()).decisions;
  }
  async getWaitingItems() {
    return (await this.load()).waiting;
  }
  async getReviewItems() {
    return (await this.load()).review;
  }
  async getCorrections() {
    return (await this.load()).corrections;
  }
  async getPeople() {
    return (await this.load()).people;
  }
  async getActivity() {
    return (await this.load()).activity;
  }
  async getTidyPlan() {
    return (await this.load()).tidy;
  }
  async getSignals() {
    return (await this.load()).signals;
  }
  async getCalendarDay() {
    return (await this.load()).calendar;
  }

  decideDecision(decisionId: string, withKey: string) {
    return this.mutate<Decision>("decideDecision", [decisionId, withKey], (s, d) => ({
      ...s,
      decisions: s.decisions.map((x) => (x.decisionId === d.decisionId ? d : x)),
    }));
  }
  undoDecision(decisionId: string) {
    return this.mutate<Decision>("undoDecision", [decisionId], (s, d) => ({ ...s, decisions: s.decisions.map((x) => (x.decisionId === d.decisionId ? d : x)) }));
  }
  deferDecision(decisionId: string) {
    return this.mutate<Decision>("deferDecision", [decisionId], (s, d) => ({
      ...s,
      decisions: [...s.decisions.filter((x) => x.decisionId !== d.decisionId), d],
    }));
  }
  sendNudge(waitingId: string) {
    return this.mutate<WaitingItem>("sendNudge", [waitingId], (s, w) => ({
      ...s,
      waiting: s.waiting.map((x) => (x.waitingId === w.waitingId ? w : x)),
    }));
  }
  escalate(waitingId: string) {
    return this.mutate<WaitingItem>("escalate", [waitingId], (s, w) => ({
      ...s,
      waiting: s.waiting.map((x) => (x.waitingId === w.waitingId ? w : x)),
    }));
  }
  answerReview(reviewId: string, choiceKey: string) {
    return this.mutate<ReviewItem>("answerReview", [reviewId, choiceKey], (s, r) => ({
      ...s,
      review: s.review.map((x) => (x.reviewId === r.reviewId ? r : x)),
    }));
  }
  undoActivity(activityId: string) {
    return this.mutate<ActivityEvent>("undoActivity", [activityId], (s, a) => ({
      ...s,
      activity: s.activity.map((x) => (x.activityId === a.activityId ? a : x)),
    }));
  }
  toggleTidyItem(tidyId: string) {
    return this.mutate<TidyPlan>("toggleTidyItem", [tidyId], (s, tidy) => ({ ...s, tidy }));
  }
  tidyAllSafe() {
    return this.mutate<TidyPlan>("tidyAllSafe", [], (s, tidy) => ({ ...s, tidy }));
  }

  /** Read-only POSTs that don't patch the snapshot. */
  private async call<T>(method: string, args: string[]): Promise<T> {
    const res = await fetch("/api/data", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method, args }) });
    if (!res.ok) await this.failed(method, res);
    return res.json() as Promise<T>;
  }
  learnFromReview(reviewId: string, choiceKey: string) {
    return this.call<{ learned: boolean; ruleId?: string }>("learnFromReview", [reviewId, choiceKey]);
  }
  getDecisionDetail(decisionId: string) {
    return this.call<DecisionDetail>("decisionDetail", [decisionId]);
  }
  // Drafting MVP — read-only for Gmail; nothing here can send.
  prepareDraft(decisionId: string) { return this.call<DraftState>("prepareDraft", [decisionId]); }
  reviseDraft(decisionId: string, instruction: string) { return this.call<DraftState>("reviseDraft", [decisionId, instruction]); }
  editDraft(decisionId: string, body: string) { return this.call<DraftState>("editDraft", [decisionId, body]); }
  getReviewDetail(reviewId: string) {
    return this.call<ReviewDetail>("reviewDetail", [reviewId]);
  }
  searchPeople(query: string) {
    return this.call<Person[]>("searchPeople", [query]);
  }
  getSignalDetail(signalId: string) {
    return this.call<SignalDetail>("signalDetail", [signalId]);
  }
  async tidyStartJob() {
    const r = await this.call<TidyJob>("tidyStartJob", []);
    this.notify(); // the global chip and the card re-read job status at once
    return r;
  }
  getTidyJob() {
    return this.call<TidyJob | null>("tidyJobStatus", []);
  }
  async tidyUndoJob(jobId: string) {
    const r = await this.call<TidyJob>("tidyUndoJob", [jobId]);
    this.notify();
    return r;
  }
  async tidySetContinuous(on: boolean) {
    const r = await this.call<{ continuousTidy: boolean }>("tidySetContinuous", [on ? "on" : "off"]);
    if (this.snapshot) { this.snapshot = { ...this.snapshot, tidy: { ...this.snapshot.tidy, continuousTidy: r.continuousTidy } }; this.notify(); }
    return r;
  }
  invalidate() { this.snapshot = null; this.notify(); }
  async tidyUndo(auditId: string) {
    const r = await this.call<TidyHistoryEntry>("tidyUndo", [auditId]);
    this.snapshot = null; this.notify();
    return r;
  }
  getTidyHistory() {
    return this.call<TidyHistoryEntry[]>("tidyHistory", []);
  }

  /** Class-1: the code travels response → caller memory, never into the cache. */
  revealSignalValue(signalId: string): Promise<string> {
    return this.revealOtpCode(signalId);
  }

  async revealOtpCode(signalId: string): Promise<string> {
    const res = await fetch("/api/data", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: "revealOtpCode", args: [signalId] }),
    });
    if (!res.ok) throw new Error(`revealOtpCode failed (${res.status})`);
    const { code } = (await res.json()) as { code: string };
    return code;
  }

  async askConfirm(conversationId: string, exchangeId: string, actionKey: string): Promise<AskExchange> {
    const res = await fetch("/api/data", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method: "askConfirm", args: [conversationId, exchangeId, actionKey] }) });
    if (!res.ok) throw new Error(`askConfirm failed (${res.status})`);
    const ex = (await res.json()) as AskExchange;
    this.notify(); // a confirmed action may have changed Today / Waiting / rules
    return ex;
  }

  private async askCall(method: string, args: string[]): Promise<AskExchange> {
    const res = await fetch("/api/data", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method, args }) });
    if (!res.ok) throw new Error(`${method} failed (${res.status})`);
    return res.json() as Promise<AskExchange>;
  }
  askRestore(conversationId: string, exchangeId: string): Promise<AskExchange> { return this.askCall("askRestore", [conversationId, exchangeId]); }
  askOpen(conversationId: string, kind: string, id: string): Promise<AskExchange> { return this.askCall("askOpen", [conversationId, kind, id]); }
  async askPeek(conversationId: string, kind: string, id: string, reveal = false): Promise<AskPeek> {
    const res = await fetch("/api/data", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method: "askPeek", args: [conversationId, kind, id, reveal ? "1" : ""] }) });
    if (!res.ok) throw new Error(`askPeek failed (${res.status})`);
    return res.json() as Promise<AskPeek>;
  }

  async ask(userText: string, conversationId = "default"): Promise<AskExchange> {
    const res = await fetch("/api/data", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: "ask", args: [userText, conversationId] }),
    });
    if (!res.ok) throw new Error(`ask failed (${res.status})`);
    return res.json() as Promise<AskExchange>;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
