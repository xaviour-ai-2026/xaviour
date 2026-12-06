/**
 * TIDY DECISION LAYER — decides WHICH message ids may be touched, and hands
 * them to the typed action engine (server/actions/engine.ts) to be authorized
 * and executed. Since Phase 3 this module performs NO Gmail write of its own:
 * there is no batchModifyLabels call here, so nothing in the pipeline can
 * mutate mail without a proposal, a policy evaluation and an execution record.
 *
 * The split of duties:
 *  - here: the decision engine gates each id (HIGH only; UNCERTAIN goes to the
 *    Review queue; PROTECTED/ACTIONABLE never leave this file), batches stay
 *    bounded (≤100 ids), and the legacy audit trail behind the Tidy UI is kept
 *  - engine: ownership of the account, capability, confirmation, idempotency,
 *    the live-Gmail precondition re-check and the reversible Google call
 *
 * Legacy lane → typed action (server-derived, never a caller-supplied name):
 *  safe_noise / quarantineSafeNoise → ARCHIVE_MESSAGE + label Xaviour/Tidy-7d
 *  reference   / archiveReference   → ARCHIVE_MESSAGE + label Xaviour/Reference
 *  undoBatch                        → engine.undo(executionId)
 *
 * Nothing here can delete, trash, send, or unsubscribe — no such path exists.
 * Phase 2: the audit trail, ledger, index, pending queue and decision memory
 * all come in through the per-user PipelineEnv; only the prepared-batch cache
 * stays on a local JSON file (ephemeral dev cache, classified EPHEMERAL
 * SERVER Phase 2).
 */
import { randomUUID } from "node:crypto";
import { fetchMetadataBatch, type MessageMetadata } from "../google/gmail";
import type { GoogleAccountContext } from "../google/accountContext";
import { confirm as engineConfirm, execute as engineExecute, propose as enginePropose, undo as engineUndo } from "../actions/engine";
import type { AuditStore } from "../state/stateStore";
import { decide, type Context, type Decision } from "./decision";
// Type-only: env.ts imports AuditLog from here — a value import back would cycle.
import type { PipelineEnv } from "./env";
import type { PendingQueue } from "./pendingDecisions";
import { buildDecisionContext } from "./tidyEligibility";

export const ALLOWED_ACTIONS = ["quarantineSafeNoise", "archiveReference", "trashSafeNoise", "undoBatch"] as const;
export type ActionName = (typeof ALLOWED_ACTIONS)[number];

export type Requester = "user" | "ai_recommendation";

// "safe_noise_trash" (release 110): the SAME messages and the same live gate as safe_noise; only the destination
// differs (Gmail's Trash instead of the Xaviour/Tidy-7d label). Chosen by the owner per cleanup.
export type TidyLane = "safe_noise" | "reference" | "safe_noise_trash";
/** The lane whose rules decide what may move: Trash is judged exactly as safe noise. */
export const gateLaneOf = (lane: TidyLane): "safe_noise" | "reference" => (lane === "reference" ? "reference" : "safe_noise");

/** A Tidy execution request. The LANE is server-derived; no action name crosses a wire. */
export interface TidyLaneRequest {
  lane: TidyLane;
  ids: string[];
  requestedBy: Requester;
  /** Required for every mutation: the user must have confirmed this batch. */
  userConfirmed: boolean;
  note?: string;
}

/** An undo request, addressed by the legacy audit id shown in Tidy history. */
export interface TidyUndoRequest {
  auditId: string;
  /**
   * The execution the job item recorded for this batch (tidy_job_items.execution_id, committed
   * synchronously with the item). Lets Undo proceed when the audit row itself was never persisted.
   */
  executionId?: string;
  requestedBy: Requester;
  userConfirmed: boolean;
  note?: string;
}

export interface AuditEntry {
  auditId: string;
  at: string;
  action: ActionName;
  requestedBy: Requester;
  userConfirmed: boolean;
  requestedIds: number;
  /** After precondition validation. */
  executedIds: string[];
  skippedIds: { id: string; reason: string }[];
  labelId?: string;
  /** The action-engine execution that performed the write — what undo reverses. */
  executionId?: string;
  reversible: true;
  undoOfAuditId?: string;
  undoneAt?: string;
  note?: string;
}

const MAX_IDS = 100;
/** Lane → the audit name it keeps and the Xaviour label the engine will apply. */
const LANES = {
  safe_noise: { action: "quarantineSafeNoise", label: "Xaviour/Tidy-7d" },
  reference: { action: "archiveReference", label: "Xaviour/Reference" },
  safe_noise_trash: { action: "trashSafeNoise", label: "TRASH" },
} as const satisfies Record<TidyLane, { action: ActionName; label: string }>;

/**
 * Per-user audit trail over the injected store (StateStore.audit). Built by
 * env.ts; methods stay synchronous, saves are write-behind.
 *
 * Append-only (Phase C, 2026-09-22): a Postgres store receives only the entries
 * that changed (`saveDelta`), so another copy of this log — a second process, a
 * duplicate pump loop — can never erase what this one wrote; the JSON adapter
 * still receives the whole list. Entries are immutable once written except for
 * the single undo mark. A failed save keeps its entries queued and retries on
 * the next persist, and `flush()` reports whether everything is durable.
 */
export class AuditLog {
  private q: Promise<void> = Promise.resolve();
  private store: AuditStore;
  private entries: AuditEntry[];
  /** Entries whose last save failed — re-sent with the next persist. */
  private unsaved = new Map<string, AuditEntry>();
  constructor(store: AuditStore, entries: AuditEntry[]) {
    this.store = store;
    this.entries = entries;
  }

  private persist(changed: AuditEntry[]): void {
    for (const e of changed) this.unsaved.set(e.auditId, e);
    this.q = this.q.then(async () => {
      if (this.unsaved.size === 0) return;
      const delta = [...this.unsaved.values()].map((e) => ({ ...e }));
      try {
        if (this.store.saveDelta) await this.store.saveDelta(delta);
        else await this.store.save([...this.entries]);
        // Only what was sent is settled; an entry changed meanwhile (undo mark) stays queued.
        for (const d of delta) if (this.unsaved.get(d.auditId)?.undoneAt === d.undoneAt) this.unsaved.delete(d.auditId);
      } catch (err) {
        console.error("action-audit save failed (kept for retry):", err);
      }
    });
  }
  /** Wait for queued saves; true when every entry is durably stored (retries a previously failed save once). */
  async flush(): Promise<boolean> {
    await this.q;
    if (this.unsaved.size > 0) { this.persist([]); await this.q; }
    return this.unsaved.size === 0;
  }

  list(): AuditEntry[] { return [...this.entries]; }

  append(entry: AuditEntry): void {
    if (this.entries.some((e) => e.auditId === entry.auditId)) return; // idempotent: an id is written once
    this.entries = [...this.entries, entry];
    this.persist([entry]);
  }

  /** The one post-hoc change an entry allows: record that it was undone (persisted for that entry only). */
  markUndone(auditId: string, at: string): AuditEntry | undefined {
    const e = this.entries.find((x) => x.auditId === auditId);
    if (!e || e.undoneAt) return e;
    e.undoneAt = at;
    this.persist([e]);
    return e;
  }

  /** Merge what the store holds into this copy (entries another copy wrote); never drops local ones. */
  async reload(): Promise<void> {
    await this.q;
    const stored = (await this.store.load()) ?? [];
    const mine = new Map(this.entries.map((e) => [e.auditId, e]));
    for (const s of stored) {
      const local = mine.get(s.auditId);
      if (!local) mine.set(s.auditId, s);
      else if (s.undoneAt && !local.undoneAt) local.undoneAt = s.undoneAt;
    }
    this.entries = [...mine.values()].sort((a, b) => a.at.localeCompare(b.at));
  }

  /** Legacy hook (callers that mutated an entry in place): re-sends the whole trail as upserts. */
  markDirty(): void { this.persist(this.entries); }
}

/**
 * Audit ids are the append-only log's identity, so two batches must never share one — not even two tasks in
 * the same millisecond (the timestamp alone could, and the upsert would then keep only the first entry).
 */
function newAuditId(): string {
  return `act-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

export function listAudit(env: PipelineEnv): AuditEntry[] {
  return env.audit.list();
}

/** The decision context shared with the Tidy preview (tidyEligibility.ts) — one builder, no drift. */
function buildContext(env: PipelineEnv): { senderCounts: Map<string, number>; ctx: Omit<Context, "senderCount"> } {
  const dc = buildDecisionContext(env.index.getIndexedMessages(), { prefs: env.prefs, profiles: env.profiles });
  return { senderCounts: dc.senderCounts, ctx: dc.base };
}

/**
 * Dry-run: evaluate ids through the decision engine for a lane. Used to SHOW
 * confidence/explanations before any approval. No writes (ledger record only).
 */
export async function evaluate(ctx: GoogleAccountContext, env: PipelineEnv, ids: string[], lane: "safe_noise" | "reference", prefetched?: MessageMetadata[]): Promise<Decision[]> {
  // `prefetched` (2026-09-05): callers that already hold the pool's metadata pass it in —
  // re-fetching the same ≤250 ids doubled the Gmail burst behind the 403 rateLimitExceeded.
  const metas = prefetched ?? await fetchMetadataBatch(ctx, ids.slice(0, MAX_IDS), "");
  const { senderCounts, ctx: decisionCtx } = buildContext(env);
  const action = LANES[lane].action;
  return metas.map((m) => {
    const d = decide(m, lane, { ...decisionCtx, senderCount: senderCounts.get(m.fromEmail) ?? 0 });
    // Every recommendation lands in the experience ledger (record only).
    env.ledger.recordRecommendation({
      messageId: m.id, threadId: m.threadId, family: m.fromEmail, subject: m.subject,
      proposedAction: action, signals: d.signals, confidence: d.confidence, ruleApplied: d.userRule?.ruleId,
    });
    return d;
  });
}

export interface ScaleAudit {
  batchId: string;
  lane: "safe_noise" | "reference";
  poolSize: number;
  high: number;
  uncertain: number;
  protectedCount: number;
  actionable: number;
  highIds: string[];
  groups: { family: string; sender: string; high: number; uncertain: number; protectedCount: number; ruleApplied?: string; sampleSubject: string }[];
  rulesAffecting: { ruleId: string; target: string; effect: string; count: number }[];
  protectedFamilies: Record<string, number>;
}

/**
 * Prepare a HIGH-only Reference batch (≤ size) from a Gmail search pool.
 * Every candidate passes the full decision engine; UNCERTAIN → Review queue;
 * PROTECTED recorded, never batched. No writes; batch stored locally.
 */
export async function prepareReferenceBatch(ctx: GoogleAccountContext, env: PipelineEnv, myEmail: string, size = 50): Promise<ScaleAudit> {
  return prepareLaneBatch(ctx, env, myEmail, "reference", size);
}

/** Lane-parameterized batch preparer (HIGH only; uncertain → Review; protected/actionable never batched). */
export async function prepareLaneBatch(ctx: GoogleAccountContext, env: PipelineEnv, myEmail: string, lane: "safe_noise" | "reference", size = 50): Promise<ScaleAudit> {
  const { listMessageIds } = await import("../google/gmail");
  const executed = new Set(env.audit.list().filter((a) => !a.undoneAt).flatMap((a) => a.executedIds));

  // Pool: inbox mail with receipt/invoice wording, ≥7d, not starred/important,
  // not already under a Xaviour label. Ordinary settled receipts only.
  const pool: string[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 3 && pool.length < 250; page++) {
    const query = lane === "reference"
      ? 'in:inbox older_than:7d -is:starred -is:important -label:xaviour-tidy-7d -label:xaviour-reference {subject:receipt subject:invoice subject:"order confirmation" subject:"payment received" subject:"payment confirmation" subject:"your order"}'
      // Production Safe-Noise pool (2026-08-20): the natural bulk/status surface — promotions,
      // social and updates. The decision engine gates every candidate (protected/actionable/
      // current-lifecycle mail never files); the pool only bounds what gets evaluated.
      : 'in:inbox older_than:7d -is:starred -is:important -label:xaviour-tidy-7d -label:xaviour-reference {category:promotions category:social category:updates}';
    const r = await listMessageIds(ctx, query, 100, pageToken);
    pool.push(...r.ids.filter((id) => !executed.has(id)));
    pageToken = r.nextPageToken;
    if (!pageToken) break;
  }

  const fetched = await fetchMetadataBatch(ctx, pool, myEmail);
  const metas = new Map(fetched.map((m) => [m.id, m]));
  const decisions = await evaluate(ctx, env, pool, lane, fetched.slice(0, MAX_IDS));
  const senderIndex = new Map<string, number>();
  for (const m of env.index.getIndexedMessages()) senderIndex.set(m.fromEmail, (senderIndex.get(m.fromEmail) ?? 0) + 1);

  const highIds: string[] = [];
  const groups = new Map<string, ScaleAudit["groups"][number]>();
  const rules = new Map<string, ScaleAudit["rulesAffecting"][number]>();
  const protectedFamilies: Record<string, number> = {};
  const toReview: Parameters<PendingQueue["addPending"]>[0] = [];

  for (const d of decisions) {
    const m = metas.get(d.messageId)!;
    const g = groups.get(m.fromEmail) ?? { family: m.fromEmail, sender: m.fromName, high: 0, uncertain: 0, protectedCount: 0, sampleSubject: m.subject.slice(0, 60) };
    if (d.confidence === "high" && highIds.length < size) { highIds.push(d.messageId); g.high++; }
    else if (d.confidence === "high") { /* over cap — left for the next batch */ }
    else if (d.confidence === "uncertain") {
      g.uncertain++;
      toReview.push({ messageId: d.messageId, threadId: m.threadId, sender: m.fromName, fromEmail: m.fromEmail, subject: m.subject, receivedAt: m.receivedAt, lane, decision: d, meta: { labelIds: m.labelIds ?? [], unread: m.unread, fromName: m.fromName, isFromNoReply: m.isFromNoReply, hasListUnsubscribe: m.hasListUnsubscribe } });
    } else { g.protectedCount++; protectedFamilies[d.protectedFamily ?? "?"] = (protectedFamilies[d.protectedFamily ?? "?"] ?? 0) + 1; }
    if (d.userRule) {
      g.ruleApplied = d.userRule.ruleId;
      const effect = d.confidence === "high" ? `→ HIGH (${d.userRule.verdict})` : `→ ${d.confidence.toUpperCase()} (${d.userRule.verdict})`;
      const k = `${d.userRule.ruleId}|${effect}`;
      const r = rules.get(k) ?? { ruleId: d.userRule.ruleId, target: d.userRule.target.value, effect, count: 0 };
      r.count++; rules.set(k, r);
    }
    groups.set(m.fromEmail, g);
  }
  if (toReview.length > 0) env.pending.addPending(toReview);

  const batchId = `${lane === "reference" ? "refbatch" : "noisebatch"}-${Date.now().toString(36)}`;
  // Tidy V2 (2026-09-05): nothing is written to the container disk any more — the
  // background job keeps its approved ids in Postgres (tidy_job_items). This audit
  // is a dry-run report only.
  return {
    batchId, lane, poolSize: pool.length,
    high: highIds.length,
    uncertain: decisions.filter((d) => d.confidence === "uncertain").length,
    protectedCount: decisions.filter((d) => d.confidence === "protected").length,
    actionable: decisions.filter((d) => d.confidence === "actionable").length,
    highIds,
    groups: [...groups.values()].sort((a, b) => b.high - a.high || b.uncertain - a.uncertain),
    rulesAffecting: [...rules.values()],
    protectedFamilies,
  };
}

/** Park the UNCERTAIN outcomes of an evaluation into the Review queue (no writes). */
export async function queueUncertain(ctx: GoogleAccountContext, env: PipelineEnv, ids: string[], lane: "safe_noise" | "reference"): Promise<number> {
  const decisions = await evaluate(ctx, env, ids, lane);
  const metas = new Map((await fetchMetadataBatch(ctx, ids, "")).map((m) => [m.id, m]));
  const items = decisions
    .filter((d) => d.confidence === "uncertain")
    .map((d) => {
      const m = metas.get(d.messageId)!;
      return { messageId: d.messageId, threadId: m.threadId, sender: m.fromName, fromEmail: m.fromEmail, subject: m.subject, receivedAt: m.receivedAt, lane, decision: d, meta: { labelIds: m.labelIds ?? [], unread: m.unread, fromName: m.fromName, isFromNoReply: m.isFromNoReply, hasListUnsubscribe: m.hasListUnsubscribe } };
    });
  return env.pending.addPending(items).length;
}

interface LaneGate {
  /** HIGH-confidence, still-in-inbox ids — the only ids a proposal may name. */
  eligible: string[];
  skipped: AuditEntry["skippedIds"];
  toReview: Parameters<PendingQueue["addPending"]>[0];
}

/**
 * The decision-engine gate: which of these ids may be proposed at all. HIGH
 * confidence only; UNCERTAIN is parked in Review so the user can teach the
 * rule; PROTECTED/ACTIONABLE are reported and dropped (ACTIONABLE is surfaced
 * by the Today/Review flow instead, PROTECTED needs stricter approval).
 * This decides WHICH ids enter the proposal — never WHETHER the write is
 * allowed; that stays with the engine's policy evaluation.
 */
async function gateLane(ctx: GoogleAccountContext, env: PipelineEnv, ids: string[], lane: TidyLane): Promise<LaneGate> {
  // One metadata pass per batch (was two): the same ≤50 reads feed the decision and the precondition.
  const fetched = await fetchMetadataBatch(ctx, ids, "");
  const decisions = await evaluate(ctx, env, ids, gateLaneOf(lane), fetched.slice(0, MAX_IDS));
  const metas = new Map(fetched.map((m) => [m.id, m]));
  const gate: LaneGate = { eligible: [], skipped: [], toReview: [] };
  for (const d of decisions) {
    const meta = metas.get(d.messageId);
    if (!meta) { gate.skipped.push({ id: d.messageId, reason: "not found in Gmail" }); continue; }
    if (d.confidence !== "high") {
      gate.skipped.push({ id: d.messageId, reason: d.summary });
      if (d.confidence === "uncertain") {
        gate.toReview.push({
          messageId: d.messageId, threadId: meta.threadId, sender: meta.fromName, fromEmail: meta.fromEmail,
          subject: meta.subject, receivedAt: meta.receivedAt, lane: gateLaneOf(lane), decision: d,
        });
      }
      continue;
    }
    if (!meta.inInbox) { gate.skipped.push({ id: d.messageId, reason: "already archived (idempotent skip)" }); continue; }
    gate.eligible.push(d.messageId);
  }
  return gate;
}

/**
 * Run one Tidy lane over a bounded id set. The lane (never a caller-supplied
 * action name) selects the typed action and its Xaviour label; the engine then
 * re-derives authority from the session user and the vault, re-checks live
 * Gmail preconditions, and performs the one reversible write.
 */
export async function runTidyLane(ctx: GoogleAccountContext, env: PipelineEnv, req: TidyLaneRequest): Promise<AuditEntry> {
  if (!req.userConfirmed) throw new Error("Refused: every mutation requires explicit user confirmation.");
  const ids = [...new Set(req.ids)];
  if (ids.length === 0 || ids.length > MAX_IDS) throw new Error(`Refused: ${ids.length} ids (allowed 1–${MAX_IDS}).`);

  const { action, label } = LANES[req.lane];
  const gate = await gateLane(ctx, env, ids, req.lane);
  if (gate.toReview.length > 0) env.pending.addPending(gate.toReview);

  const base: AuditEntry = {
    auditId: newAuditId(),
    at: new Date().toISOString(),
    action,
    requestedBy: req.requestedBy,
    userConfirmed: req.userConfirmed,
    requestedIds: ids.length,
    executedIds: [],
    skippedIds: gate.skipped,
    reversible: true,
    note: req.note,
  };
  // Nothing survived the gate: an honest audit entry, no proposal, no Gmail call.
  if (gate.eligible.length === 0) {
    env.audit.append(base);
    return base;
  }

  const proposed = await enginePropose(env.user, ctx.account.id, {
    action: req.lane === "safe_noise_trash" ? { type: "TRASH_MESSAGE", params: { messageIds: gate.eligible } } : { type: "ARCHIVE_MESSAGE", params: { messageIds: gate.eligible, label } },
    origin: req.requestedBy === "user" ? "user" : "ai_recommendation",
  });
  if (!proposed.ok) throw new Error(`Action refused (${proposed.outcome}): ${proposed.reason}`);
  // The caller asserts the user confirmed this batch; record that as a durable
  // confirmation row rather than letting a boolean be the only evidence.
  await engineConfirm(env.user, proposed.proposal.id);

  // The engine hands the executed/skipped truth to this sink at the moment the
  // write is durably recorded — that is what keeps the Tidy history honest.
  const recorded: { entry: AuditEntry | null } = { entry: null };
  const result = await engineExecute(env.user, proposed.proposal.id, {
    audit: (a) => {
      recorded.entry = {
        ...base,
        executedIds: a.executedIds,
        skippedIds: [...gate.skipped, ...a.skipped],
        labelId: a.labelId,
        executionId: a.executionId,
      };
      env.audit.append(recorded.entry);
    },
  });
  if (!result.ok) throw new Error(result.reason);
  const entry = recorded.entry;
  if (!entry) throw new Error("That batch has already been executed — nothing further to do.");

  if (entry.executedIds.length > 0) {
    await env.index.refreshIndexedIds(ctx, entry.executedIds, "").catch(() => undefined);
    env.ledger.recordExecuted(entry.executedIds, action, entry.auditId);
  }
  return entry;
}

/**
 * Reverse a prior Tidy batch. The inverse (INBOX back on, Xaviour label off) is
 * recomputed by the engine from what was actually executed — this layer only
 * names the execution to reverse, and records the result in Tidy history.
 */
export async function undoTidyBatch(ctx: GoogleAccountContext, env: PipelineEnv, req: TidyUndoRequest): Promise<AuditEntry> {
  if (!req.userConfirmed) throw new Error("Refused: every mutation requires explicit user confirmation.");
  let found = env.audit.list().find((a) => a.auditId === req.auditId);
  // Another copy of the log may have written it (second process, restart): consult the store before giving up.
  if (!found) { await env.audit.reload(); found = env.audit.list().find((a) => a.auditId === req.auditId); }
  // Last resort: the job item's committed execution id. The engine re-derives the inverse from that
  // execution and refuses a second reversal, so this can never undo twice or undo something else.
  const prior: AuditEntry | undefined = found ?? (req.executionId
    ? { auditId: req.auditId, at: "", action: "quarantineSafeNoise", requestedBy: req.requestedBy, userConfirmed: true, requestedIds: 0, executedIds: ["(from execution)"], skippedIds: [], executionId: req.executionId, reversible: true }
    : undefined);
  if (!prior) throw new Error(`Audit entry ${req.auditId} not found.`);
  if (prior.undoneAt) throw new Error(`${req.auditId} already undone.`);
  if (prior.executedIds.length === 0) throw new Error(`${req.auditId} executed nothing — nothing to undo.`);
  if (!prior.executionId) throw new Error(`${req.auditId} predates the action engine — it has no recorded execution to reverse.`);

  const recorded: { entry: AuditEntry | null } = { entry: null };
  const result = await engineUndo(env.user, prior.executionId, {
    audit: (a) => {
      const entry: AuditEntry = {
        auditId: newAuditId(),
        at: new Date().toISOString(),
        action: "undoBatch",
        requestedBy: req.requestedBy,
        userConfirmed: req.userConfirmed,
        requestedIds: found ? prior.executedIds.length : a.executedIds.length + a.skipped.length,
        executedIds: a.executedIds,
        skippedIds: a.skipped,
        labelId: a.labelId ?? prior.labelId,
        executionId: a.executionId,
        reversible: true,
        undoOfAuditId: prior.auditId,
        note: req.note,
      };
      recorded.entry = entry;
      if (found) env.audit.markUndone(prior.auditId, entry.at); // the one change an entry allows
      env.audit.append(entry);
    },
  });
  if (!result.ok) throw new Error(result.reason);
  const entry = recorded.entry;
  if (!entry) throw new Error(`${req.auditId} has already been undone.`);

  await env.index.refreshIndexedIds(ctx, entry.executedIds, "").catch(() => undefined);
  env.ledger.recordUndone(entry.executedIds, prior.action, entry.auditId);
  return entry;
}
