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
import { seedDecisions } from "./seed-decisions";
import {
  seedActivity,
  seedCalendar,
  seedOtpCodes,
  seedReviews,
  seedSignals,
  seedSummary,
  seedTidyPlan,
  seedUser,
  seedWaiting,
} from "./seed-items";
import { seedPeople } from "./seed-people";
import { askResponseFor } from "./ask-responses";

/**
 * In-memory implementation of the API contract, seeded with demo data.
 * Phase 3 swaps this for a real implementation without touching components.
 */
export class MockDataProvider implements DataProvider {
  private decisions: Decision[] = structuredClone(seedDecisions);
  private waiting: WaitingItem[] = structuredClone(seedWaiting);
  private reviews: ReviewItem[] = structuredClone(seedReviews);
  private corrections: Correction[] = [];
  private people: Person[] = structuredClone(seedPeople);
  private activity: ActivityEvent[] = structuredClone(seedActivity);
  private signals: Signal[] = structuredClone(seedSignals);
  private calendar: CalendarDay = structuredClone(seedCalendar);
  private summary: TodaySummary = structuredClone(seedSummary);
  private tidyPlan: TidyPlan = structuredClone(seedTidyPlan);
  private exchanges: AskExchange[] = [];
  private listeners = new Set<() => void>();

  private notify() {
    for (const l of this.listeners) l();
  }

  private find<T>(items: T[], pred: (t: T) => boolean, what: string): T {
    const item = items.find(pred);
    if (!item) throw new Error(`Mock: ${what} not found`);
    return item;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Mock data is always there: no sync lifecycle to report. */
  getLoadStatus(): LoadStatus {
    return { phase: "ready", retryInMs: null, reason: null };
  }
  async refresh(): Promise<void> {
    this.notify();
  }

  async getUser(): Promise<UserProfile> {
    return seedUser;
  }

  async getTodaySummary(): Promise<TodaySummary> {
    return this.summary;
  }

  async getDecisions(): Promise<Decision[]> {
    return this.decisions;
  }

  // All mutations are immutable: getters hand out new references so
  // reference-equality checks in the UI (and React bail-outs) see changes.
  async decideDecision(decisionId: string, withKey: string): Promise<Decision> {
    const prev = this.find(this.decisions, (x) => x.decisionId === decisionId, "decision");
    const next: Decision = {
      ...prev,
      state: "decided",
      decidedWith: withKey,
      decidedAt: new Date().toISOString(),
    };
    this.decisions = this.decisions.map((x) => (x.decisionId === decisionId ? next : x));
    this.notify();
    return next;
  }

  async undoDecision(decisionId: string): Promise<Decision> {
    const d = { ...this.decisions.find((x) => x.decisionId === decisionId)!, state: "pending" as const, decidedWith: undefined, decidedAt: undefined };
    this.decisions = this.decisions.map((x) => (x.decisionId === decisionId ? d : x));
    this.notify();
    return d;
  }
  async deferDecision(decisionId: string): Promise<Decision> {
    const prev = this.find(this.decisions, (x) => x.decisionId === decisionId, "decision");
    const next: Decision = { ...prev, state: "deferred" };
    // Deferred decisions rejoin the back of the queue.
    this.decisions = [...this.decisions.filter((x) => x.decisionId !== decisionId), next];
    this.notify();
    return next;
  }

  async getWaitingItems(): Promise<WaitingItem[]> {
    return this.waiting;
  }

  private updateWaiting(waitingId: string, state: WaitingItem["state"]): WaitingItem {
    const prev = this.find(this.waiting, (x) => x.waitingId === waitingId, "waiting item");
    const next: WaitingItem = { ...prev, state };
    this.waiting = this.waiting.map((x) => (x.waitingId === waitingId ? next : x));
    this.notify();
    return next;
  }

  async sendNudge(waitingId: string): Promise<WaitingItem> {
    return this.updateWaiting(waitingId, "nudged");
  }

  async escalate(waitingId: string): Promise<WaitingItem> {
    return this.updateWaiting(waitingId, "escalated");
  }

  async getReviewItems(): Promise<ReviewItem[]> {
    return this.reviews;
  }

  async answerReview(reviewId: string, choiceKey: string): Promise<ReviewItem> {
    const prev = this.find(this.reviews, (x) => x.reviewId === reviewId, "review item");
    const choice = this.find(prev.choices, (c) => c.key === choiceKey, "review choice");
    const now = new Date().toISOString();
    const next: ReviewItem = { ...prev, state: "answered", verdict: { choiceKey, answeredAt: now } };
    this.reviews = this.reviews.map((x) => (x.reviewId === reviewId ? next : x));
    this.corrections = [
      ...this.corrections,
      {
        correctionId: `corr-${reviewId}`,
        reviewId,
        choiceKey,
        choiceLabel: choice.label,
        recordedAt: now,
      },
    ];
    this.notify();
    return next;
  }

  /** Demo-only stubs for the UAT-pass-1 contract additions (mock has no Gmail). */
  async learnFromReview(): Promise<{ learned: boolean; ruleId?: string }> {
    return { learned: true, ruleId: "mock-rule" };
  }
  // Drafting MVP (mock): a fixed demo draft so the Focus Draft tab is exercisable without Bedrock; never sends.
  private drafts = new Map<string, DraftState>();
  async prepareDraft(decisionId: string): Promise<DraftState> {
    const d = this.decisions.find((x) => x.decisionId === decisionId);
    const cur = this.drafts.get(decisionId);
    if (cur) return cur;
    const next: DraftState = { decisionId, status: "ready", subject: null, body: `Hi ${d?.person.name.split(" ")[0] ?? "there"},

Thanks for this — ${d ? d.recommendedAction.title.toLowerCase() : "noted"}. I'll come back to you with the details by [date].

Best,
Alexander`, intent: "Acknowledge and commit to a follow-up.", origin: "ai", revisions: 0, canSend: false, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, latencyMs: 0 } };
    this.drafts.set(decisionId, next);
    return next;
  }
  async reviseDraft(decisionId: string, instruction: string): Promise<DraftState> {
    const cur = await this.prepareDraft(decisionId);
    const next: DraftState = { ...cur, body: `${cur.body}

(revised: ${instruction})`, origin: "revised", revisions: cur.revisions + 1 };
    this.drafts.set(decisionId, next);
    return next;
  }
  async editDraft(decisionId: string, body: string): Promise<DraftState> {
    const cur = await this.prepareDraft(decisionId);
    const next: DraftState = { ...cur, body, origin: "edited" };
    this.drafts.set(decisionId, next);
    return next;
  }
  async getDecisionDetail(decisionId: string): Promise<DecisionDetail> {
    const d = this.decisions.find((x) => x.decisionId === decisionId)!;
    return { decisionId, thread: [], original: { from: d.person.name, to: "you", when: d.sourceRef.receivedAt, subject: d.headline, body: d.evidenceExcerpt, attachments: [], attachmentsKnown: false }, openInGmailUrl: "#", replyInGmailUrl: "#" };
  }
  async getReviewDetail(reviewId: string): Promise<ReviewDetail> {
    const r = this.reviews.find((x) => x.reviewId === reviewId)!;
    return { reviewId, title: r.subject, summary: r.narrative, excerpt: r.evidence, thread: [], previous: [], openOriginalUrl: "#", replyUrl: "#" };
  }
  async searchPeople(query: string): Promise<Person[]> {
    const q = query.toLowerCase();
    return this.people.filter((p) => p.name.toLowerCase().includes(q) || (p.email ?? "").includes(q));
  }
  async getSignalDetail(signalId: string): Promise<SignalDetail> {
    const sig = this.signals.find((s) => s.signalId === signalId)!;
    return { signalId, title: sig.title, subject: sig.typeLabel, from: sig.title, receivedAt: sig.sourceRef.receivedAt, facts: [{ label: "Demo", value: "Mock data — no original to open" }], links: [], excerpt: sig.meta, openOriginalUrl: "#" };
  }
  private mockJob: TidyJob | null = null;
  async tidyStartJob(): Promise<TidyJob> {
    const plan = await this.getTidyPlan();
    this.mockJob = { jobId: "mock-job", status: "complete", approved: plan.safeToTidy, moved: plan.safeToTidy, skipped: 0, review: 0, failed: 0, restored: 0, startedAt: new Date().toISOString(), completedAt: new Date().toISOString() };
    return this.mockJob;
  }
  async getTidyJob(): Promise<TidyJob | null> {
    return this.mockJob;
  }
  async tidyUndoJob(): Promise<TidyJob> {
    if (this.mockJob) this.mockJob = { ...this.mockJob, status: "undone", restored: this.mockJob.moved, undoneAt: new Date().toISOString() };
    return this.mockJob!;
  }
  async tidySetContinuous(on: boolean): Promise<{ continuousTidy: boolean }> {
    this.tidyPlan = { ...this.tidyPlan, continuousTidy: on }; this.notify();
    return { continuousTidy: on };
  }
  invalidate(): void { this.notify(); }
  async tidyUndo(auditId: string): Promise<TidyHistoryEntry> {
    return { auditId, at: new Date().toISOString(), action: "Undo", itemCount: 0 };
  }
  async getTidyHistory(): Promise<TidyHistoryEntry[]> {
    return [];
  }
  async getCorrections(): Promise<Correction[]> {
    return this.corrections;
  }

  async getPeople(): Promise<Person[]> {
    return this.people;
  }

  async getActivity(): Promise<ActivityEvent[]> {
    return this.activity;
  }

  async undoActivity(activityId: string): Promise<ActivityEvent> {
    const prev = this.find(this.activity, (x) => x.activityId === activityId, "activity event");
    if (!prev.undoable) throw new Error("Mock: activity event is not undoable");
    const next: ActivityEvent = { ...prev, undone: true };
    this.activity = this.activity.map((x) => (x.activityId === activityId ? next : x));
    // Undo restores the underlying items: the "handled quietly" count drops
    // everywhere it is shown (agent chip, hero, completion pills).
    this.summary = {
      ...this.summary,
      handledQuietly: Math.max(0, this.summary.handledQuietly - prev.itemCount),
    };
    this.notify();
    return next;
  }

  async getTidyPlan(): Promise<TidyPlan> {
    return this.tidyPlan;
  }

  async toggleTidyItem(tidyId: string): Promise<TidyPlan> {
    this.find(this.tidyPlan.items, (x) => x.tidyId === tidyId, "tidy item");
    this.tidyPlan = {
      ...this.tidyPlan,
      items: this.tidyPlan.items.map((x) =>
        x.tidyId === tidyId ? { ...x, done: !x.done } : x,
      ),
    };
    this.notify();
    return this.tidyPlan;
  }

  async tidyAllSafe(): Promise<TidyPlan> {
    this.tidyPlan = {
      ...this.tidyPlan,
      items: this.tidyPlan.items.map((x) =>
        x.status === "safe" ? { ...x, done: true } : x,
      ),
    };
    this.notify();
    return this.tidyPlan;
  }

  async getSignals(): Promise<Signal[]> {
    return this.signals;
  }

  revealSignalValue(signalId: string): Promise<string> {
    return this.revealOtpCode(signalId);
  }

  async revealOtpCode(signalId: string): Promise<string> {
    const code = seedOtpCodes[signalId];
    if (!code) throw new Error("Mock: no OTP for signal");
    return code;
  }

  async getCalendarDay(): Promise<CalendarDay> {
    return this.calendar;
  }

  /** Mock: actions are display-only; confirming just echoes. */
  async askConfirm(_conversationId: string, _exchangeId: string, actionKey: string): Promise<AskExchange> {
    return this.ask(actionKey);
  }

  async askRestore(_conversationId: string, exchangeId: string): Promise<AskExchange> {
    return this.exchanges.find((e) => e.exchangeId === exchangeId) ?? this.ask("(back)");
  }
  async askPeek(_conversationId: string, kind: string, id: string): Promise<AskPeek> {
    return { kind: kind as AskPeek["kind"], id, title: id, subtitle: "mock", summary: "Quick Peek (mock)", excerpt: "", revealed: true, hasCode: false, related: [] };
  }
  async askOpen(_conversationId: string, _kind: string, id: string): Promise<AskExchange> {
    return this.ask(`Open ${id}`);
  }

  async ask(userText: string): Promise<AskExchange> {
    const exchange: AskExchange = {
      exchangeId: `ask-${this.exchanges.length + 1}`,
      userText,
      response: askResponseFor(userText),
      at: new Date().toISOString(),
    };
    this.exchanges.push(exchange);
    this.notify();
    return exchange;
  }
}
