/**
 * Decision experience ledger — one inspectable record per message decision,
 * enriched as it moves through the pipeline:
 *   recommendation (signals, confidence, proposed action)
 *   → user confirmation / correction
 *   → learned rule (if any)
 *   → executed action + audit id
 *   → undo (if later reversed)
 * Purely a record for inspection and future analysis. Nothing reads it to
 * change behaviour — no self-learning from its own actions, no fine-tuning.
 * Phase 2: persistence flows through an injected DomainStore (StateStore.ledger)
 * instead of a direct .xaviour-cache file — Postgres per tenant by default,
 * legacy JSON with XAVIOUR_STATE=json. Methods stay synchronous over the
 * loaded entries; saves are write-behind through a serialized queue.
 */
import type { DomainStore } from "../state/stateStore";
import type { Confidence, Signal } from "./decision";

export interface LedgerEntry {
  entryId: string; // one per (messageId, proposedAction) — enriched in place
  messageId: string;
  threadId: string;
  /** Sender mailbox — the message-family key we learn rules against. */
  family: string;
  subject: string;
  proposedAction: string; // e.g. archiveReference
  signals: Signal[];
  confidence: Confidence;
  /** Learned rule that decided/affected the recommendation, if any. */
  ruleApplied?: string;
  recommendedAt: string;
  /** The user's answer: confirmed / corrected(choice) / skipped. */
  userResponse?: { verdict: string; at: string };
  /** Rule created from that response, if any. */
  ruleLearned?: string;
  executed?: { auditId: string; at: string };
  undone?: { auditId: string; at: string };
  /** Shadow-mode AI second opinion (record only — never drives an action). */
  ai?: AiRecord;
}

/** One AI adjudication attempt for a message: cost, latency, verdict, agreement. */
export interface AiRecord {
  runId: string;
  modelId: string;
  at: string;
  outcome: "ok" | "retried_ok" | "budget" | "timeout" | "malformed" | "error" | "run_timeout";
  calls: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  estCostUsd: number;
  /** Derived: does the model's description map to the proposed lane? */
  recommendation?: "file" | "keep_inbox" | "unsure";
  /** The model's description in the shared vocabulary (semantics.ts). */
  semantic?: { senderType: string; sector: string; intent: string; lifecycle: string; risk: string };
  /** Where policy.ts puts that description. */
  aiDestination?: string;
  confidence?: number;
  reason?: string;
  /** Deterministic engine's confidence at the time (always "uncertain" today). */
  deterministic: Confidence;
  agreesWithDeterministic?: boolean;
  /** Filled later from the user's Review verdict: did he side with the AI? */
  userAgreed?: boolean;
  note?: string;
}

const key = (messageId: string, action: string) => `${action}:${messageId}`;

/** Review verdicts map to file / keep; "skip"-style verdicts leave agreement unknown. */
function withUserAgreement(ai: AiRecord | undefined, verdict: string): AiRecord | undefined {
  if (!ai?.recommendation || ai.recommendation === "unsure") return ai; // "unsure" is not a claim to score
  if (/\bagreed\b/i.test(verdict)) return { ...ai, userAgreed: true }; // explicit markers win
  if (/\bcorrected\b/i.test(verdict)) return { ...ai, userAgreed: false };
  const v = /auto_file|yes.*file|^file/i.test(verdict) ? "file" : /keep_inbox|keep.*inbox|never/i.test(verdict) ? "keep_inbox" : null;
  return v ? { ...ai, userAgreed: ai.recommendation === v } : ai;
}

/**
 * Per-user ledger handle over the injected store. Constructed by the pipeline
 * env (env.ts) once per user; the load happens there so methods stay sync.
 */
export class LedgerLog {
  private q: Promise<void> = Promise.resolve();
  private store: DomainStore<LedgerEntry[]>;
  private entries: LedgerEntry[];
  constructor(store: DomainStore<LedgerEntry[]>, entries: LedgerEntry[]) {
    this.store = store;
    this.entries = entries;
    // recordAI is handed around as a bare callback (drafter/adjudicator/answer/search) — keep `this`.
    this.recordAI = this.recordAI.bind(this);
  }

  /** Write-behind: serialized so saves never interleave; errors surface in the log, not the request. */
  private persist(): void {
    const snapshot = [...this.entries];
    this.q = this.q.then(() => this.store.save(snapshot)).catch((err) => console.error("ledger save failed:", err));
  }
  /** Await outstanding writes (tests / graceful paths). */
  flush(): Promise<void> { return this.q; }

  /** Record (or refresh) a recommendation. Idempotent per (message, action). */
  recordRecommendation(input: Omit<LedgerEntry, "entryId" | "recommendedAt">): LedgerEntry {
    const id = key(input.messageId, input.proposedAction);
    const existing = this.entries.find((e) => e.entryId === id);
    const entry: LedgerEntry = {
      ...(existing ?? {}),
      ...input,
      entryId: id,
      recommendedAt: existing?.recommendedAt ?? new Date().toISOString(),
    };
    this.entries = existing ? this.entries.map((e) => (e.entryId === id ? entry : e)) : [...this.entries, entry];
    this.persist();
    return entry;
  }

  recordUserResponse(messageId: string, action: string, verdict: string, ruleLearned?: string): void {
    const id = key(messageId, action);
    const at = new Date().toISOString();
    if (!this.entries.some((e) => e.entryId === id)) {
      // A response can arrive for a message that never went through evaluate()
      // (e.g. actionable families). Never drop a user confirmation: upsert.
      this.entries = [...this.entries, { entryId: id, messageId, threadId: "", family: "", subject: "", proposedAction: action, signals: [], confidence: "actionable", recommendedAt: at, userResponse: { verdict, at }, ruleLearned }];
    } else {
      this.entries = this.entries.map((e) => (e.entryId === id ? { ...e, userResponse: { verdict, at }, ruleLearned: ruleLearned ?? e.ruleLearned, ai: withUserAgreement(e.ai, verdict) } : e));
    }
    this.persist();
  }

  /** Attach (or replace) the AI record on an entry. Upserts so a run never loses a record. */
  recordAI(messageId: string, action: string, ai: AiRecord): void {
    const id = key(messageId, action);
    if (!this.entries.some((e) => e.entryId === id)) {
      this.entries = [...this.entries, { entryId: id, messageId, threadId: "", family: "", subject: "", proposedAction: action, signals: [], confidence: ai.deterministic, recommendedAt: ai.at, ai }];
    } else {
      this.entries = this.entries.map((e) => (e.entryId === id ? { ...e, ai } : e));
    }
    this.persist();
  }

  recordExecuted(messageIds: string[], action: string, auditId: string): void {
    const at = new Date().toISOString();
    const ids = new Set(messageIds.map((m) => key(m, action)));
    this.entries = this.entries.map((e) => (ids.has(e.entryId) ? { ...e, executed: { auditId, at } } : e));
    this.persist();
  }

  recordUndone(messageIds: string[], action: string, undoAuditId: string): void {
    const at = new Date().toISOString();
    const ids = new Set(messageIds.map((m) => key(m, action)));
    this.entries = this.entries.map((e) => (ids.has(e.entryId) ? { ...e, undone: { auditId: undoAuditId, at } } : e));
    this.persist();
  }

  listLedger(): LedgerEntry[] {
    return [...this.entries];
  }
}

/**
 * Default no-op recorder. The deep AI paths (drafter / adjudicator / answer /
 * search) take `record?: typeof recordAI` and every runtime orchestrator now
 * threads the per-user `LedgerLog.recordAI` in; this fallback exists only so
 * unit tests can call those functions without a store — it records nothing.
 */
export function recordAI(messageId: string, action: string, ai: AiRecord): void {
  void messageId; void action; void ai; // intentionally unrecorded without a per-user ledger
}
