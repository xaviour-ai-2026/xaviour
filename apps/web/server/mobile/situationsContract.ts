/**
 * The vNext mobile Situation contract (xaviour.mobile.situations/1).
 *
 * ONE versioned projection the iPhone renders: four permanent sections (Today, Decide, Waiting,
 * Tidy), one transient Live Now item, and the actions the server is willing to perform for each
 * Situation. It mirrors the Swift Codable types 1:1. Nothing provider-shaped crosses it: no Gmail
 * message or thread id, no header, no scope, no internal enum name — the phone sees sentences,
 * times, opaque ids and opaque action ids, and asks the server to act by naming an action id.
 *
 * Every field that the backend cannot fill from real state is null or empty. The client renders
 * absence calmly; it never substitutes a person, a deadline, a draft or evidence of its own.
 */

export const SITUATIONS_CONTRACT = "xaviour.mobile.situations/1" as const;

export type SectionKey = "today" | "decide" | "waiting" | "tidy";
export type AttentionLevel = "now" | "soon" | "calm" | "overdue";
export type SituationKind = "decision" | "recommendation" | "clarification" | "waiting" | "tidy";

/** What performing an action changes — drives the confirmation and the copy, never the authority. */
export type ActionEffect = "xaviour_state" | "gmail_draft" | "gmail_archive" | "read";

/** A server-defined action. The phone shows `label` and sends back `actionId`; the server decides the rest. */
export interface ActionDTO {
  actionId: string;
  label: string;
  role: "primary" | "secondary" | "answer" | "correction" | "orbit";
  effect: ActionEffect;
  reversible: boolean;
  /** Present when the server requires an explicit second step before it acts. */
  confirm: ConfirmDTO | null;
  /** The phone must send this input (the reviewed draft text, verbatim). */
  input: "draft_text" | null;
  /** One line shown after it succeeds ("Saved in Gmail drafts"). */
  doneLabel: string;
}

export interface ConfirmDTO {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
}

export interface PartyDTO {
  name: string;
  initials: string;
  /** Only what the backend actually knows (role, company, "First time writing to you"). Never invented. */
  relationshipLabel: string | null;
}

export interface NextMoveDTO {
  owner: "you" | "them";
  /** "Your move" · "Your call" · "Jonas's move". */
  label: string;
  /** A stated window only ("before Thursday"); null when nothing was stated. */
  when: string | null;
}

/** Something Xaviour prepared. `text` is null until it exists — the phone never fills it in. */
export interface PreparedDTO {
  kind: "draft" | "nudge";
  label: string;
  text: string | null;
  status: "ready" | "on_request";
}

export interface TrackDTO {
  since: string;
  sinceLabel: string;
  nextCheckAt: string | null;
  nextCheckLabel: string | null;
  /** True only when the backend's aging says overdue. A soft review point is never a deadline. */
  late: boolean;
}

export interface TidyDTO {
  readyCount: number;
  groups: { label: string; count: number }[];
  examples: string[];
  protectedGroups: { label: string; count: number }[];
  continuous: boolean;
  job: {
    jobId: string;
    status: "running" | "complete" | "cancelled" | "undoing" | "undone";
    approved: number;
    moved: number;
    held: number;
    failed: number;
    restored: number;
    /** 0018: who started it and how it ended. Absent on rows that predate provenance. */
    origin?: "manual" | "continuous" | "legacy";
    outcome?: "completed" | "completed_with_issues" | "failed" | "unknown";
    outcomeLabel?: string;
  } | null;
  /**
   * Truthful Handled metrics (2026-10-06), from action/execution records — never the index count:
   * knownRoutine = understood as routine; handledCurrent = archived by Xaviour and still archived;
   * verifiedHandled = confirmed against live Gmail; restored = brought back; unknown = outcome unresolved.
   */
  handled: {
    knownRoutine: number;
    handledCurrent: number;
    verifiedHandled: number;
    handledRecently: number;
    restored: number;
    unknown: number;
    lines: string[];
    categories: { label: string; count: number }[];
  };
  /** The standing Auto Handle decision and its consent copy (the server's words). */
  autoHandle: { enabled: boolean; title: string; explanation: string; stateLabel: string };
}

export interface SituationDTO {
  situationId: string;
  /** Hash of everything below. Actions must echo it; a mismatch is refused as stale. */
  version: string;
  section: SectionKey;
  kind: SituationKind;
  attentionLevel: AttentionLevel;
  /** Card eyebrow ("Prepared for you", "Needs clarifying", "Past due"). */
  label: string;
  title: string;
  summary: string | null;
  party: PartyDTO | null;
  nextMove: NextMoveDTO | null;
  dueAt: string | null;
  /** When the source arrived and where from, for the quiet provenance line. */
  receivedAt: string | null;
  sourceLabel: string | null;
  recommendation: string | null;
  prepared: PreparedDTO | null;
  alternative: { title: string; detail: string; actionId: string } | null;
  track: TrackDTO | null;
  tidy: TidyDTO | null;
  primaryAction: ActionDTO | null;
  secondaryActions: ActionDTO[];
  answers: ActionDTO[];
  corrections: ActionDTO[];
  /** Orbit's contextual verbs for this Situation, in order. Never hard-coded on the phone. */
  orbitActions: ActionDTO[];
  canCorrect: boolean;
  hasDetail: boolean;
}

export interface SectionDTO {
  key: SectionKey;
  title: string;
  subtitle: string;
  /** Outcome line for the chooser ("3 need you now"). */
  outcome: string;
  count: number;
  /**
   * items     — at least one Situation.
   * all_clear — the backend positively knows there is nothing (current sync, connected).
   * unknown   — empty, but the backend cannot vouch for it (still reading, last sync failed, disconnected).
   */
  state: "items" | "all_clear" | "unknown";
  emptyTitle: string;
  emptyLine: string;
  situations: SituationDTO[];
}

export interface LiveNowDTO {
  liveId: string;
  version: string;
  category: "flight" | "package" | "reservation" | "calendar" | "security" | "code";
  source: string;
  title: string;
  what: string;
  /** Verb the phone pairs with the remaining time ("Departs · 24m"); null = no countdown. */
  peekVerb: string | null;
  /** Peek text when there is no countdown ("New sign-in"). */
  peekLabel: string;
  needsAction: boolean;
  needLabel: string;
  /** Source expiry. Null when the backend has no authoritative time: the phone must not count down. */
  expiresAt: string | null;
  expiryBasis: "stated" | "policy" | "none";
  /** Verification lease: hide after this even if the source time is unknown. */
  verifiedUntil: string | null;
  resolvedAt: string | null;
  clearsLabel: string;
  context: { when: string; source: string; text: string }[];
  actions: ActionDTO[];
}

/**
 * Today's calendar (optional, 2026-10-07): the same Google Calendar read the pipeline already does, as a quick overview.
 * `next` is the first event that has not started yet; a v1 client ignores the whole field.
 */
export interface CalendarDayDTO {
  dayLabel: string;
  headline: string;
  summary: string;
  items: { when: string; title: string; detail: string | null; startsAt: string | null; endsAt: string | null; allDay: boolean }[];
  next: { when: string; title: string } | null;
}

export interface MobileSituationsResponse {
  contract: typeof SITUATIONS_CONTRACT;
  generatedAt: string;
  connection: {
    state: "connected" | "attentionRequired" | "disconnected";
    accountLabel: string | null;
    reason: string | null;
  };
  freshness: {
    /** cold = nothing read yet · syncing = refresh running · failed = last refresh failed · ready = current. */
    phase: "cold" | "syncing" | "failed" | "ready";
    label: string | null;
    degraded: boolean;
  };
  quiet: { handledQuietly: number; line: string } | null;
  sections: SectionDTO[];
  liveNow: LiveNowDTO | null;
  calendar?: CalendarDayDTO | null;
  /**
   * Optional (iOS reads it when present, 2026-10-24): the one truthful summary of the mailbox. "clear" is positive knowledge
   * (sync current, account connected, nothing in Today or Decide); "checking" while the first read or a refresh runs;
   * "degraded" after a failed refresh; "disconnected" without a usable account; "needs_you" when Today or Decide holds anything.
   */
  header?: { status: "clear" | "needs_you" | "checking" | "degraded" | "disconnected"; line: string | null };
}

/** On-demand detail for one Situation (fetched when the sheet opens; never part of the main payload). */
export interface SituationDetailDTO {
  situationId: string;
  version: string;
  verified: { label: string; lines: string[] } | null;
  evidence: { title: string; lines: { text: string; source: string | null }[] } | null;
  /** `when` is an ISO timestamp the phone formats. */
  timeline: { when: string; source: string; text: string }[];
  /** `when` is the day panel's own label ("14:00"). */
  calendar: { when: string; text: string }[];
  people: { name: string; initials: string; relationshipLabel: string | null }[];
  sources: { title: string; meta: string }[];
  prepared: PreparedDTO | null;
  excerpt: string | null;
}

/** POST /actions response: what happened, what can undo it, and the refreshed projection. */
export interface ActionResultDTO {
  ok: true;
  doneLabel: string;
  undo: { situationId: string; action: ActionDTO } | null;
  followUp: { situationId: string; action: ActionDTO } | null;
  draft: { text: string } | null;
  code: string | null;
  situations: MobileSituationsResponse;
}
