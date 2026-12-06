/**
 * vNext domain types (Architecture v1, Part 1 sections 2-4, 6, 10, 11).
 * Synthetic slice only: nothing here is wired to production code, a database or a provider.
 * Rule that shapes every type below: persisted records hold references, normalized metadata
 * and short derived facts. No type that is persisted has a field for raw message content.
 */

export type Source = "gmail" | "google_calendar" | "teams" | "files" | "user" | "executor";
export type EventType =
  | "message.received" | "message.sent" | "calendar.created" | "file.referenced"
  | "user.decision" | "user.feedback";

/** Who is acting. Always built by the server from the authenticated session, never from a payload. */
export interface Session { tenantId: string; userId: string }

export interface ProviderRef { connector: Source; accountId: string; objectId: string; containerId: string; revision: string }

/** Provider-neutral metadata. Titles and names only: never a body. */
export interface EventMeta {
  author: string;
  participants: string[];
  title: string;
  replyTo?: string;
  tokens: string[];
  links: string[];
  attachmentNames: string[];
  startsAt?: string;
  audience?: "internal" | "external_ok";
  /** Set by the connector when the provider object was created by our own Executor (echo). */
  executionRef?: string;
  /** Content-free descriptors for user events (e.g. a decision kind, an edit length delta). */
  descriptor?: Record<string, string | number | boolean>;
}

export interface IncomingEvent {
  tenantId: string; userId: string; source: Source; type: EventType;
  providerRef: ProviderRef; occurredAt: string; meta: EventMeta;
}
export interface XEvent extends IncomingEvent {
  id: string; dedupeKey: string; observedAt: string;
  trust: "provider_content_untrusted" | "system";
}

// ── Trust ────────────────────────────────────────────────────────────────────
export type RelationshipClass =
  | "self" | "my_team" | "my_company" | "customer" | "partner" | "vendor" | "personal" | "automated" | "unknown_external";
export type Provenance = "user_confirmed" | "deterministic" | "seed" | "model" | "default";
export type OriginClass = "internal_only" | "shared_external" | "unknown";
export type Boundary = "internal" | "external" | "mixed" | "unknown";
export interface Party { id: string; kind: "person" | "org"; display: string; orgId?: string }

// ── Correlation ──────────────────────────────────────────────────────────────
export type Tier = "T1" | "T2" | "T3" | "user";
export interface EvidenceLink {
  id: string; seq: number; situationId: string; eventId: string; tier: Tier; basis: string[]; confidence: number;
  createdBy: string; createdAt: string; status: "active" | "retracted"; retractedBy?: string; reason?: string;
}
/** `atLinkSeq` marks which links already existed at merge time, so unmerge can tell later arrivals apart without relying on clocks. */
export interface MergeRecord { id: string; survivorId: string; absorbedId: string; movedLinkIds: string[]; atLinkSeq: number; by: string; reason: string; at: string; undoneAt?: string }
export type LinkDecision =
  | { kind: "linked"; situationId: string; link: EvidenceLink }
  | { kind: "created"; situationId: string; link: EvidenceLink; relatedTo: string[] };

// ── Derived items: each one is owned by the event it was derived from ────────
export type Presence = "Post" | "Relay" | "Chrono" | "Scribe" | "Circle";
export type Topic = "data_location" | "timeline" | "pricing";
/** Every derived item carries its tenant and its provenance (the event it came from and what derived it). */
interface ItemBase { id: string; tenantId: string; eventId: string; derivedBy: string; confidence: number; presence: Presence }
/** A typed value is preferred over prose: it can be compared, validated and shown without storing a sentence. */
export interface TypedValue { type: "date" | "percent" | "place"; value: string }
/**
 * DerivedFact: RESTRICTED DERIVED METADATA. Short label (max 160 chars) plus an optional typed value.
 * Never a body, an excerpt, a credential or payment data. Lives and dies with its Situation.
 */
export interface FactItem extends ItemBase { kind: "fact"; topic: Topic; text: string; value?: TypedValue }
export interface AskItem extends ItemBase { kind: "ask"; from: string; to: string; topics: Topic[]; what: string; dueBasis: "stated" | "none" }
export interface CommitmentItem extends ItemBase { kind: "commitment"; owner: string; counterpart: string; topics: Topic[]; what: string }
export interface AnswerItem extends ItemBase { kind: "answer"; by: string; topics: Topic[]; viaExecutor: boolean }
export interface DeadlineItem extends ItemBase { kind: "deadline"; at: string; basis: "stated"; label: string }
export interface RiskTagItem extends ItemBase { kind: "risk_tag"; tag: "possible_injection" | "mentions_pricing" }
/** Closed vocabulary of observable features that mean a human message MAY require action. Content-free. */
export type AskIndicator =
  | "direct_question" | "user_addressed" | "explicit_request" | "deadline" | "approval_request" | "commitment_language" | "previous_unresolved_ask";
/**
 * PossibleAsk (ask-omission guard): deterministic pre-analysis saw protected indicators, but the model returned no
 * ask or commitment. Omission is not evidence of quiet, so this keeps the Situation in front of the user until they
 * reply, confirm nothing is needed, or dismiss. Carries indicator codes only: never text from the message.
 */
export interface PossibleAskItem extends ItemBase { kind: "possible_ask"; from: string; to: string; indicators: AskIndicator[] }
/**
 * Notice: an automated message with a consequence (payment failed, past due, security violation, support reply).
 * Families and severity are a closed vocabulary; `resolves` lists families that good news in this message settles.
 * `basis` says who judged it: the deterministic header rules, or a model asked about an uncertain subject.
 */
export interface NoticeItem extends ItemBase { kind: "notice"; families: string[]; severity: "high" | "medium" | "none"; resolves: string[]; basis: "deterministic" | "model" }
export type DerivedItem = FactItem | AskItem | CommitmentItem | AnswerItem | DeadlineItem | RiskTagItem | PossibleAskItem | NoticeItem;

/**
 * `suggested_answered`: a model read someone else's message as settling the ask. That reading alone never
 * makes the system quiet; it needs deterministic evidence (the user replied) or the user's confirmation.
 */
export type AskStatus = "open" | "partially_answered" | "suggested_answered" | "answered_by_user" | "answered_by_other";
export interface AskView extends AskItem { status: AskStatus; remaining: Topic[] }
export interface CommitmentView extends CommitmentItem { status: "open" | "suggested_fulfilled" | "fulfilled" }
/** Resolved only deterministically: the user replied to that person afterwards, or said nothing is needed. */
export interface PossibleAskView extends PossibleAskItem { status: "open" | "answered_by_user" | "confirmed_no_action" }

/** A notice is open until the user acknowledges it. Later good news only suggests it is settled; "info" is good news itself. */
/**
 * `demand` is what the notice asks of the user NOW, computed on read and never stored: "act" (a human action is
 * clearly required), "know" (consequential, worth knowing now) or "none" (the user acknowledged it, or it is good news
 * itself). There is no smaller demand for an open notice, and later good news does not change it: header evidence
 * never lowers a notice.
 */
/** Phase 3G: `superseded` = the sender's own later word settled it (handled); `conflicted` = settled, then raised again (the user decides). */
export interface NoticeView extends NoticeItem { status: "open" | "superseded" | "conflicted" | "acknowledged" | "info"; demand: "act" | "know" | "none" }
/**
 * Why a Situation is or is not in front of the user (Phase 3A attention boundary). Important is not "needs you":
 *   needs_you            the user's judgment, approval, reply, confirmation or action is required
 *   must_know            consequential and worth knowing now; no decision is required (shown, never CLEAR)
 *   not_fully_understood something may matter and could not be safely classified; never quiet
 *   watching             an unresolved state Xaviour follows; nothing is required yet. Only from verified state
 *                        (the user's own Sent mail, their acknowledgement or deferral), never from a header
 *   quiet                safely absorbed
 */
export type Attention = "needs_you" | "must_know" | "not_fully_understood" | "watching" | "quiet";

/** What the user has told Xaviour about derived items. Durable, content-free (ids only). */
export interface Marks { confirmedResolved: Set<string>; ignoredAnswers: Set<string>; retractedFacts: Set<string>; readByUser: Set<string> }
/** A requested change that would let a party see internal information. Applied only after an explicit second step. */
export interface TrustElevation { id: string; tenantId: string; userId: string; partyId: string; from: RelationshipClass; to: RelationshipClass; internalSourcesExposed: number; createdAt: string; expiresAt: string; appliedAt?: string }

/** A pointer to evidence. `content.mode` is the slot reserved for expiring excerpts; v1 is ref-only. */
export interface EvidenceRef { id: string; eventId: string; provider: ProviderRef; originClass: OriginClass; content: { mode: "ref_only" } }

// ── Situation ────────────────────────────────────────────────────────────────
export type SituationState =
  | "forming" | "watching" | "prepared" | "needs_user" | "deferred" | "acting" | "verifying" | "resolved" | "merged";
export type Level = "low" | "medium" | "high";
export interface Assessment { urgency: Level; importance: Level; risk: Level; confidence: number }
export interface Situation {
  id: string; tenantId: string; userId: string;
  version: number; contextVersion: number;
  title: string; kind: "reply_owed" | "my_commitment" | "waiting_on_other" | "awareness" | "notice";
  state: SituationState; stateCause: string; resolution?: "by_user_action" | "resolved_elsewhere" | "dismissed";
  understanding: "full" | "partial";
  /** Set when an execution outcome must be looked at by the user before anything else is prepared. */
  hold?: "WRITEBACK_NOT_FOUND" | "EXECUTION_OUTCOME_UNKNOWN";
  accountRef?: string; boundary: Boundary; parties: { partyId: string; cls: RelationshipClass }[];
  assessment: Assessment; presences: Presence[];
  relatedTo: string[]; lineage: { mergedFrom: string[]; mergedInto?: string; splitFrom?: string };
  deferredUntil?: string; createdAt: string; updatedAt: string;
  /** When the context last changed materially. A preparation policy waits for this to settle before drafting. */
  contextChangedAt: string;
}

// ── Actions, proposals, Guardian ─────────────────────────────────────────────
export type ActionType = "CREATE_DRAFT" | "SEND_EMAIL" | "CREATE_CALENDAR_EVENT";
export type FreshnessRequirement = "required" | "advisory" | "none";
export interface ReplyAction { type: "SEND_EMAIL"; accountId: string; containerId: string; to: string[] }

export type Verdict = "PASS" | "REQUIRE_USER" | "REPLAN" | "BLOCK";
export interface Reason { code: string; checkId: string; detail: string }
export interface GuardianResult { mode: "advisory" | "authoritative"; verdict: Verdict; reasons: Reason[] }

export interface Proposal {
  id: string; situationId: string; version: number; basedOnContextVersion: number;
  action: ReplyAction; intent: string;
  /** The newest message from someone else in the destination conversation when this was prepared: what it replies to. */
  anchorEventId: string;
  /** The asks and commitments this reply is meant to settle. "One reply per ask" is judged on these. */
  targetIds: string[];
  /**
   * Per target, the topics that were already covered by someone else when this was prepared. Approving the
   * proposal accepts that reading for those topics, and only those.
   */
  acceptedTopics: Record<string, Topic[]>;
  /** Hashes of the lines of the last model-written body, so an edit cannot relabel the model's words as the user's. */
  modelLineHashes: string[];
  /** Hash and length only. The text lives in the ephemeral draft store, then in the provider's Drafts. */
  contentHash: string; contentLength: number;
  citedFactIds: string[]; citedEvidence: EvidenceRef[];
  origin: "prepared" | "replanned" | "edited_by_user";
  guardian: GuardianResult;
  status: "presented" | "executing" | "executed" | "unknown" | "stale" | "withdrawn";
  verified?: boolean; createdAt: string;
}

export interface DecisionRecord {
  id: string; tenantId: string; userId: string; proposalId: string; proposalVersion: number;
  contextVersion: number; contentHash: string; at: string;
  draftProposalId?: string; sendProposalId?: string;
}

/**
 * Ledger of sends, keyed by conversation and by the message being answered. It is what makes "one reply per
 * inbound" hold across merges and splits, and what an unresolved outcome hangs on (not the Situation row).
 */
export interface SendRecord {
  id: string; decisionId: string; accountId: string; containerId: string; anchorEventId: string; targetIds: string[]; acceptedTopics: Record<string, Topic[]>;
  status: "executing" | "executed" | "unknown" | "failed"; verified: boolean; messageId?: string;
}

export interface CapabilityRun {
  capabilityId: string; version: string; modelClass: "none" | "small" | "strong"; items: number; outcome: string; contributionHash: string;
  /** Ask-omission guard: protected indicators the deterministic pre-analysis saw on this event, whatever the model then did. */
  indicators?: AskIndicator[];
}
/** Content-free record of one Orchestrator turn. A reader should be able to follow the story from these alone. */
export interface TurnRecord {
  id: string; situationId: string; trigger: string; at: string;
  versionIn: number; versionOut: number; contextVersion: number;
  capabilities: CapabilityRun[]; guardian?: { mode: string; verdict: Verdict; codes: string[]; replans: number };
  stateFrom: SituationState; stateTo: SituationState; notes: string[]; retries: number;
}
export interface Receipt {
  id: string; situationId: string; proposalId: string; proposalVersion: number; action: ActionType;
  approvedBy: string; approvedAt: string; verified: boolean; summary: string; undo: string;
}

export interface SourceLease { accountId: string; source: Source; verifiedAt: string; verifiedUntil: string; lastError?: string; reauthRequired?: boolean }
/** MUST_KNOW: nothing to decide, but something consequential to be aware of. It is not CLEAR. */
export type CanvasStatus = "CLEAR" | "NEEDS_YOU" | "MUST_KNOW" | "CHECKING" | "DEGRADED" | "DISCONNECTED";
