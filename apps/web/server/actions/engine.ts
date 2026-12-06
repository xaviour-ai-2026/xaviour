/**
 * THE action engine: propose → confirm → execute → undo.
 *
 * Every execution re-derives its own authority server-side. Nothing the caller
 * passes is trusted as authorization: the proposal is re-loaded under RLS and
 * user scope, the Google account is re-resolved from the vault (which proves
 * ownership and health), capabilities come from the persisted granted scopes,
 * the confirmation is looked up (never a boolean from a payload), and the
 * Google context is rebuilt from that account — so a caller cannot execute
 * against an account or resource it does not own even with correct ids.
 *
 * Order (fail-closed): resolve proposal → resolve+own account → capabilities →
 * confirmation → policy → idempotency reservation → confirmation consumption →
 * external-start commit → Google call → durable completion.
 *
 * All security records are written synchronously (repository.ts), never
 * through the Phase 2 write-behind queue.
 */
import { capabilitiesOf, getVault } from "../vault";
import type { GoogleAccountRecord } from "../vault/store";
import { contextFor, getBroker } from "../google/accountContext";
import type { GoogleAccountContext } from "../google/accountContext";
import type { AuthenticatedUser } from "../identity";
import { ACTION_POLICY, evaluatePolicy, type PolicyOutcome } from "./policy";
import * as repo from "./repository";
import { RedactionError } from "../state/redaction";
import type { ExecutionRecord, ProposalRecord } from "./repository";
import { performGmailAction, ResourceRejected, type AdapterResult } from "./gmailAdapter";
import { fetchMetadataBatch, findLabelId } from "../google/gmail";
import { parseAction, resourceRefsOf, resourceTypeOf, type ActionType, type TypedAction } from "./types";
import { bodyHash, dropDraftBody, putDraftBody, takeDraftBody } from "./draftContent";
import { appliedCheck, isMailMove, verifyExecution, type MailMove, type VerifyDeps } from "./verify";

/** Test seam: the readers post-write verification uses (never set in production). */
let verifyDepsOverride: VerifyDeps | null = null;
export function _setVerifyDepsForTests(deps: VerifyDeps | null): void { verifyDepsOverride = deps; }

export interface ProposeInput {
  /** Untrusted {type, params} — parsed through the closed vocabulary. */
  action: unknown;
  origin: "user" | "ai_recommendation" | "system";
  aiUsed?: boolean;
  aiModel?: string | null;
  aiConfidence?: number | null;
  evidence?: unknown[];
}

export type ProposeResult =
  | { ok: true; proposal: ProposalRecord; outcome: PolicyOutcome; confirmationRequired: boolean }
  | { ok: false; outcome: PolicyOutcome | "unknown_action" | "invalid_params"; reason: string };

export type ExecuteResult =
  | { ok: true; status: "executed"; execution: ExecutionRecord; executedIds: string[]; skipped: { id: string; reason: string }[]; verification?: "verified" | "unverified" }
  | { ok: true; status: "already_executed"; execution: ExecutionRecord }
  | { ok: false; status: "refused"; outcome: PolicyOutcome; reason: string }
  | { ok: false; status: "duplicate_in_flight" | "needs_reconcile" | "failed"; execution?: ExecutionRecord; reason: string };

/** Legacy Tidy-history hook so the existing UI trail keeps working. */
export interface AuditSink {
  (entry: {
    executionId: string;
    proposalId: string;
    actionType: ActionType;
    executedIds: string[];
    skipped: { id: string; reason: string }[];
    labelId?: string;
    undoOf?: string;
  }): void;
}

/** Resolve the account the PROPOSAL names, proving ownership through the vault. */
async function resolveAccount(user: AuthenticatedUser, accountId: string): Promise<GoogleAccountRecord | null> {
  const vault = await getVault();
  try {
    return await vault.requireOwnedAccount(user, accountId);
  } catch {
    return null; // not this user's account (or absent) — never leaks which
  }
}

const accountUsable = (a: GoogleAccountRecord) => !a.revokedAt && !a.reconnectRequiredAt && Boolean(a.encryptedRefreshToken);

/** Actions that reach other people (mail, invites): the ones the per-user daily ceiling counts. */
const OUTBOUND: ActionType[] = ["SEND_EMAIL", "CREATE_CALENDAR_EVENT"];

/**
 * Per-user ceiling on outbound actions in a rolling 24 h, across every path (vNext, Dock, iOS, /api/actions), so one
 * account cannot turn Xaviour into a bulk sender. XAVIOUR_DAILY_SEND_CAP: unset = 50; "0" = sends paused for everyone
 * (the operator's switch); malformed = 0, so a typo closes sending rather than opening it.
 */
export function dailySendCap(env: Record<string, string | undefined> = process.env): number {
  const raw = env.XAVIOUR_DAILY_SEND_CAP;
  if (raw === undefined || raw.trim() === "") return 50;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/**
 * Deterministic default idempotency key: same proposal + same targets = same
 * key, so an accidental double-submit of one proposal cannot double-execute.
 */
function defaultIdempotencyKey(proposal: ProposalRecord): string {
  return `p:${proposal.id}`;
}

/**
 * Create a proposal. Policy is evaluated here so the UI knows up-front whether
 * a confirmation will be required, but this evaluation is advisory only: it is
 * re-run from scratch at execution time.
 */
export async function propose(
  user: AuthenticatedUser,
  googleAccountId: string,
  input: ProposeInput,
): Promise<ProposeResult> {
  const parsed = parseAction(input.action);
  if (!parsed.ok) return { ok: false, outcome: parsed.error, reason: parsed.detail };
  const action = parsed.action;

  const account = await resolveAccount(user, googleAccountId);
  if (!account) return { ok: false, outcome: "INVALID_ACCOUNT", reason: "Google account not found for this user." };

  // Human-composer-only actions, driven by the POLICY TABLE (never a list
  // maintained here): a new action opts in by setting `humanOnly`, so it can
  // never be forgotten. See ActionPolicy.humanOnly for exactly what this does
  // and does not guarantee — the real gate for anything leaving the mailbox
  // is the explicit confirmation record, not this label.
  if (ACTION_POLICY[action.type]?.humanOnly && input.origin !== "user") {
    return { ok: false, outcome: "PROHIBITED", reason: `${action.type} is only available to the user's own composer.` };
  }

  const decision = evaluatePolicy({
    type: action.type,
    capabilities: capabilitiesOf(account),
    accountUsable: accountUsable(account),
    hasConfirmation: false, // a fresh proposal never carries one
  });
  if (decision.outcome === "PROHIBITED" || decision.outcome === "MISSING_CAPABILITY" || decision.outcome === "INVALID_ACCOUNT") {
    return { ok: false, outcome: decision.outcome, reason: decision.reason };
  }

  // A draft body is raw content (EPHEMERAL SERVER in the Phase 2 data
  // classification): it is held in memory and only its hash/length is durable.
  let draftBody: string | null = null;
  let evidence = input.evidence;
  let persistedParams = action.params as Record<string, unknown>;
  // Bodied actions are declared in the policy table, never listed here.
  if (ACTION_POLICY[action.type]?.hasEphemeralBody) {
    const p = action.params as { body: string };
    draftBody = p.body;
    const { body: _omitted, ...rest } = p as Record<string, unknown> & { body: string };
    persistedParams = rest;
    evidence = [...(input.evidence ?? []), { bodyChars: draftBody.length, bodySha256: bodyHash(draftBody) }];
  }

  let proposal: ProposalRecord;
  try {
    proposal = await repo.createProposal(user, {
      googleAccountId,
      actionType: action.type,
      resourceType: resourceTypeOf(action.type),
      resourceRefs: resourceRefsOf(action),
      params: persistedParams,
      policyDecision: decision.outcome,
      confirmationRequired: decision.confirmationRequired,
      origin: input.origin,
      aiUsed: input.aiUsed,
      aiModel: input.aiModel ?? null,
      aiConfidence: input.aiConfidence ?? null,
      evidence,
    });
  } catch (err) {
    // RedactionError means the payload carried something credential-shaped —
    // a refusal the caller must see, never an unhandled 500.
    if (err instanceof RedactionError) return { ok: false, outcome: "invalid_params", reason: err.message };
    throw err;
  }
  if (draftBody !== null) putDraftBody(user, proposal.id, draftBody);
  return { ok: true, proposal, outcome: decision.outcome, confirmationRequired: decision.confirmationRequired };
}

/**
 * Record an explicit confirmation for one proposal. A browser boolean is never
 * authority — this row is, and it is single-use, expiring and pinned to both
 * the user and the exact action type of that proposal.
 */
export async function confirm(
  user: AuthenticatedUser,
  proposalId: string,
  method: "explicit_ui" | "explicit_rule" = "explicit_ui",
): Promise<{ ok: boolean; reason?: string; confirmationId?: string }> {
  const proposal = await repo.getProposal(user, proposalId);
  if (!proposal) return { ok: false, reason: "Proposal not found." };
  if (new Date(proposal.expiresAt).getTime() < Date.now()) return { ok: false, reason: "Proposal expired." };
  if (proposal.status === "EXECUTED") return { ok: false, reason: "Proposal already executed." };

  const existing = await repo.getLiveConfirmation(user, proposalId);
  if (existing) return { ok: true, confirmationId: existing.id }; // idempotent
  const rec = await repo.createConfirmation(user, proposalId, proposal.actionType, method);
  await repo.setProposalStatus(user, proposalId, "CONFIRMED");
  return { ok: true, confirmationId: rec.id };
}

interface ExecuteOptions {
  idempotencyKey?: string;
  audit?: AuditSink;
  /** Internal: set when this execution reverses another one. */
  reversalOf?: string;
  /** Internal: an inverse action supplied by undo() instead of the proposal's. */
  overrideAction?: TypedAction;
  /**
   * Draft body re-supplied by the client for CREATE_DRAFT/COMPOSE_DRAFT.
   * NOT trusted as content authority: it is accepted only when its SHA-256
   * matches the hash recorded on the proposal at propose time. Exists because
   * the ephemeral body store is per-process and propose/execute may land on
   * different ECS tasks.
   */
  clientBody?: string;
}

export async function execute(
  user: AuthenticatedUser,
  proposalId: string,
  opts: ExecuteOptions = {},
): Promise<ExecuteResult> {
  // 1. Proposal under RLS + user scope (a guessed foreign id resolves to null).
  const proposal = await repo.getProposal(user, proposalId);
  if (!proposal) return { ok: false, status: "refused", outcome: "INVALID_RESOURCE", reason: "Proposal not found." };
  if (!opts.reversalOf && new Date(proposal.expiresAt).getTime() < Date.now()) {
    return { ok: false, status: "refused", outcome: "STALE_RESOURCE", reason: "Proposal expired; re-propose." };
  }

  // 2. Account ownership + health, re-resolved from the vault.
  const account = await resolveAccount(user, proposal.googleAccountId);
  if (!account) return { ok: false, status: "refused", outcome: "INVALID_ACCOUNT", reason: "Google account not found for this user." };

  // 3. Capabilities from PERSISTED granted scopes; 4. confirmation record.
  const capabilities = capabilitiesOf(account);
  const confirmation = await repo.getLiveConfirmation(user, proposal.id);

  // 5. Policy — deterministic, no AI input of any kind.
  // Re-validate the STORED params through the closed vocabulary. Persistence
  // is not a trust boundary: redaction drops/truncates fields, so whatever
  // comes back out must satisfy the schema again before it can reach Google.
  let action: TypedAction;
  if (opts.overrideAction) {
    action = opts.overrideAction;
  } else {
    // Restore the ephemeral draft body (never persisted) before validating.
    let restored: Record<string, unknown> = proposal.params;
    if (ACTION_POLICY[proposal.actionType]?.hasEphemeralBody) {
      let body = takeDraftBody(user, proposal.id);
      if (body === null && typeof opts.clientBody === "string") {
        // Different task than propose(): accept the client's copy ONLY when it
        // hashes to exactly what the proposal recorded — content cannot drift.
        const recorded = proposal.evidence.find(
          (e): e is { bodySha256: string } => typeof (e as { bodySha256?: unknown })?.bodySha256 === "string",
        );
        if (recorded && bodyHash(opts.clientBody) === recorded.bodySha256) body = opts.clientBody;
      }
      if (body === null) {
        return { ok: false, status: "refused", outcome: "STALE_RESOURCE", reason: "Draft content expired; re-propose the reply." };
      }
      restored = { ...proposal.params, body };
    }
    const reparsed = parseAction({ type: proposal.actionType, params: restored });
    if (!reparsed.ok) {
      return { ok: false, status: "refused", outcome: "INVALID_RESOURCE", reason: `Stored action no longer valid: ${reparsed.detail}` };
    }
    action = reparsed.action;
  }
  const decision = evaluatePolicy({
    type: action.type,
    capabilities,
    accountUsable: accountUsable(account),
    // The confirmation must belong to the action being executed — a row minted
    // for action X must never authorize action Y on the same proposal (the
    // undo path is exactly where the two can diverge).
    hasConfirmation: Boolean(confirmation && confirmation.actionType === action.type),
  });
  if (!decision.allowed) {
    return { ok: false, status: "refused", outcome: decision.outcome, reason: decision.reason };
  }

  // 5b. Outbound volume, checked before anything is reserved or consumed (an undo is never outbound).
  if (!opts.reversalOf && OUTBOUND.includes(action.type)) {
    const cap = dailySendCap();
    if (cap === 0) return { ok: false, status: "refused", outcome: "DAILY_LIMIT", reason: "Sending is paused right now. Nothing was sent." };
    if ((await repo.countRecentOutbound(user, OUTBOUND, 24)) >= cap) {
      return { ok: false, status: "refused", outcome: "DAILY_LIMIT", reason: `You've reached today's limit of ${cap} sends. Nothing was sent; try again tomorrow.` };
    }
  }

  // 6. Idempotency reservation — the arbiter for concurrent/duplicate attempts.
  // A caller-supplied key is NAMESPACED under its proposal, so it can never
  // collide with (or pre-empt) the engine's own `p:` / `undo:` slots — those
  // are derived server-side only.
  const key = opts.reversalOf
    ? `undo:${opts.reversalOf}`
    : opts.idempotencyKey
      ? `p:${proposal.id}:c:${opts.idempotencyKey}`
      : defaultIdempotencyKey(proposal);
  const reservation = await repo.reserveExecution(user, {
    proposalId: proposal.id,
    googleAccountId: account.id,
    actionType: action.type,
    idempotencyKey: key,
    confirmationId: confirmation?.id ?? null,
    reversalOf: opts.reversalOf ?? null,
  });
  switch (reservation.status) {
    case "already_executed":
      return { ok: true, status: "already_executed", execution: reservation.execution };
    case "duplicate_in_flight":
      return { ok: false, status: "duplicate_in_flight", execution: reservation.execution, reason: "An identical action is already running." };
    case "needs_reconcile":
      return {
        ok: false, status: "needs_reconcile", execution: reservation.execution,
        reason: "A previous attempt reached Google with an unknown outcome; reconcile before retrying.",
      };
    case "failed_final":
      return { ok: false, status: "failed", execution: reservation.execution, reason: "This action previously failed permanently." };
  }
  const execution = reservation.execution;

  // ONE proposal authorizes ONE execution. A retry under the SAME key replays
  // its prior result above; winning a FRESH slot against an already-executed
  // proposal would instead be a second authorization — including re-doing work
  // the user had explicitly undone — so it is closed out and refused here.
  if (!opts.reversalOf && proposal.status === "EXECUTED") {
    await repo.completeExecution(user, execution.id, { state: "FAILED_FINAL", errorClass: "proposal_already_executed" });
    return { ok: false, status: "refused", outcome: "ALREADY_EXECUTED", reason: "This proposal has already been executed." };
  }

  // 7. Consume the confirmation, tying it to THIS execution. Single-use: a
  //    replay finds it consumed and the execution is closed out as final.
  if (decision.confirmationRequired) {
    if (!confirmation) {
      await repo.completeExecution(user, execution.id, { state: "FAILED_FINAL", errorClass: "missing_confirmation" });
      return { ok: false, status: "refused", outcome: "CONFIRMATION_REQUIRED", reason: "Confirmation required." };
    }
    const consumed = await repo.consumeConfirmation(user, confirmation.id, execution.id, action.type);
    if (!consumed) {
      await repo.completeExecution(user, execution.id, { state: "FAILED_FINAL", errorClass: "confirmation_unavailable" });
      return { ok: false, status: "refused", outcome: "CONFIRMATION_REQUIRED", reason: "Confirmation already used or expired." };
    }
  }

  // 8. Rebuild the Google context from the OWNED account — never from a caller.
  const ctx: GoogleAccountContext = contextFor(account, await getBroker());

  // 9. External call, bracketed by durable state transitions.
  await repo.markExternalStarted(user, execution.id);
  let mutationStarted = false;
  try {
    const result: AdapterResult = await performGmailAction(ctx, action, {
      selfEmail: account.email,
      onMutationStart: () => { mutationStarted = true; },
      eventKey: proposal.id, // a Calendar insert is keyed to its proposal: one proposal, one event
    });
    const completed = await repo.completeExecution(user, execution.id, {
      state: "SUCCEEDED",
      result: { executedIds: result.executedIds, skipped: result.skipped, inverse: result.inverse },
      googleResourceRef: result.googleRef,
    });
    if (!opts.reversalOf) await repo.setProposalStatus(user, proposal.id, "EXECUTED");
    if (ACTION_POLICY[action.type]?.hasEphemeralBody) dropDraftBody(user, proposal.id);
    // Post-write verification (2026-10-06): Gmail accepting the call is not the mailbox changing. Archive and
    // unarchive are re-read from live metadata before anything downstream may call them handled. Ambiguous →
    // the execution goes to UNKNOWN_NEEDS_RECONCILE and the reconcile path settles it; nothing is audited yet.
    let verification: "verified" | "unverified" | undefined;
    if (isMailMove(action.type) && result.executedIds.length > 0) {   // release 111: Trash and Restore too
      const v = await verifyExecution(user, ctx, completed, verifyDepsOverride ?? undefined).catch(() => null);
      if (v?.verification === "ambiguous") {
        const settled = (await repo.getExecution(user, execution.id)) ?? completed;
        return { ok: false, status: "needs_reconcile", execution: settled, reason: `Verification found ${v.notApplied.length + v.missing.length} of ${result.executedIds.length} not in the expected state; reconciling from live mailbox state.` };
      }
      verification = v?.verification === "verified" ? "verified" : "unverified";
    }
    opts.audit?.({
      executionId: execution.id, proposalId: proposal.id, actionType: action.type,
      executedIds: result.executedIds, skipped: result.skipped,
      labelId: typeof result.googleRef.labelId === "string" ? result.googleRef.labelId : undefined,
      undoOf: opts.reversalOf,
    });
    return { ok: true, status: "executed", execution: (await repo.getExecution(user, execution.id)) ?? completed, executedIds: result.executedIds, skipped: result.skipped, verification };
  } catch (err) {
    // Precondition/ownership rejections happen before any write: final, no
    // external effect. Anything failing AFTER a mutation began has an unknown
    // outcome and must never be blindly repeated.
    const resourceIssue = err instanceof ResourceRejected;
    const state = resourceIssue ? "FAILED_FINAL" : mutationStarted ? "UNKNOWN_NEEDS_RECONCILE" : "FAILED_RETRYABLE";
    const errorClass = resourceIssue ? err.kind : mutationStarted ? "external_outcome_unknown" : "pre_call_failure";
    const settled = await repo.completeExecution(user, execution.id, { state, errorClass });
    if (resourceIssue) {
      return { ok: false, status: "refused", outcome: err.kind, reason: err.message };
    }
    return {
      ok: false,
      status: state === "UNKNOWN_NEEDS_RECONCILE" ? "needs_reconcile" : "failed",
      execution: settled, // the id reconciliation needs (Phase C)
      reason: state === "UNKNOWN_NEEDS_RECONCILE"
        ? "The Google call started but its outcome is unknown; reconcile before retrying."
        : "The action failed before reaching Google and can be retried.",
    };
  }
}

/**
 * Reverse a previously successful, reversible execution. The inverse action is
 * computed by the adapter at execution time (never by a caller or a model) and
 * runs through the same authorization pipeline under its own idempotency key.
 */
export async function undo(
  user: AuthenticatedUser,
  executionId: string,
  opts: { audit?: AuditSink } = {},
): Promise<ExecuteResult> {
  const original = await repo.getExecution(user, executionId);
  if (!original) return { ok: false, status: "refused", outcome: "INVALID_RESOURCE", reason: "Execution not found." };
  if (original.state !== "SUCCEEDED") {
    return { ok: false, status: "refused", outcome: "STALE_RESOURCE", reason: `Cannot undo an execution in state ${original.state}.` };
  }
  if (original.reversedBy) {
    return { ok: false, status: "refused", outcome: "ALREADY_EXECUTED", reason: "Already undone." };
  }
  if (!ACTION_POLICY[original.actionType]?.reversible) {
    return { ok: false, status: "refused", outcome: "PROHIBITED", reason: `${original.actionType} is not reversible.` };
  }
  const inverse = (original.result as { inverse?: TypedAction } | null)?.inverse;
  if (!inverse) {
    return { ok: false, status: "refused", outcome: "INVALID_RESOURCE", reason: "Nothing to reverse (no inverse recorded)." };
  }

  const result = await execute(user, original.proposalId, {
    reversalOf: original.id,
    overrideAction: inverse,
    audit: opts.audit,
  });
  if (result.ok && result.status === "executed") {
    await repo.markReversed(user, original.id, result.execution.id);
  }
  return result;
}

/** An EXTERNAL_STARTED older than this has lost its owner (a Gmail call plus client retries finishes well inside it). */
export const STALE_EXTERNAL_SECONDS = 180;

export type ReconcileOutcome =
  | { ok: true; state: "SUCCEEDED"; executedIds: string[]; notApplied: string[]; labelId?: string; reversalOf: string | null }
  | { ok: true; state: "FAILED_RETRYABLE"; checked: number }
  | { ok: false; reason: string };

/**
 * Settle an archive/unarchive execution whose Google outcome is unknown (Phase C; first used by hand in
 * Checkpoint A.1, 2026-09-07). Reads the live label state of every targeted message — metadata only — and
 * records the verified truth. Never repeats the Google call itself.
 *
 *   applied = the effect is visible: ARCHIVE → out of INBOX **and** carrying the Xaviour label (so mail
 *             the user archived by hand is never claimed); UNARCHIVE → back in INBOX.
 *   forward (ARCHIVE): any applied → SUCCEEDED over exactly the applied ids, with the inverse for them, so
 *             Undo restores what really moved; none applied → FAILED_RETRYABLE.
 *   reversal (UNARCHIVE): all applied → SUCCEEDED and the original is marked reversed; otherwise
 *             FAILED_RETRYABLE, and the normal undo retry converges (already-restored ids are skipped).
 *
 * Accepts UNKNOWN_NEEDS_RECONCILE, or EXTERNAL_STARTED older than STALE_EXTERNAL_SECONDS (owner died).
 */
export async function reconcileUnknown(user: AuthenticatedUser, executionId: string): Promise<ReconcileOutcome> {
  const exec = await repo.getExecution(user, executionId);
  if (!exec) return { ok: false, reason: "Execution not found." };
  if (exec.state !== "UNKNOWN_NEEDS_RECONCILE" && exec.state !== "EXTERNAL_STARTED") return { ok: false, reason: `Nothing to reconcile: execution is ${exec.state}.` };
  const proposal = await repo.getProposal(user, exec.proposalId);
  if (!proposal) return { ok: false, reason: "Proposal not found." };
  // The action that was attempted: a reversal ran its original's recorded inverse, a forward run its proposal.
  let action: TypedAction | null = null;
  if (exec.reversalOf) {
    const original = await repo.getExecution(user, exec.reversalOf);
    action = (original?.result as { inverse?: TypedAction } | null)?.inverse ?? null;
  } else {
    const parsed = parseAction({ type: proposal.actionType, params: proposal.params });
    action = parsed.ok ? parsed.action : null;
  }
  // Release 111: Trash and Restore are reconciled the same way, from Gmail's own TRASH and INBOX labels.
  if (!action || !isMailMove(action.type)) {
    return { ok: false, reason: "Only archive, unarchive, trash and restore executions can be reconciled from label state." };
  }
  const moveType: MailMove = action.type;
  const forward = moveType === "ARCHIVE_MESSAGE" || moveType === "TRASH_MESSAGE";
  const byLabel = moveType === "ARCHIVE_MESSAGE" || moveType === "UNARCHIVE_MESSAGE";
  const account = await resolveAccount(user, proposal.googleAccountId);
  if (!account || !accountUsable(account)) return { ok: false, reason: "Account not usable." };
  const ctx: GoogleAccountContext = contextFor(account, await getBroker());
  const params = action.params as { messageIds: string[]; label?: string };
  const label = byLabel ? params.label ?? "Xaviour/Reference" : "TRASH";
  const labelId = (byLabel ? await findLabelId(ctx, label) : null) ?? undefined;
  const settle = (input: Omit<Parameters<typeof repo.resolveUnknownExecution>[2], "staleAfterSeconds">) =>
    repo.resolveUnknownExecution(user, exec.id, { ...input, staleAfterSeconds: STALE_EXTERNAL_SECONDS });
  const metas = await fetchMetadataBatch(ctx, params.messageIds, account.email);
  if (metas.length === 0) {
    // Every targeted message is gone from the mailbox: nothing can be proven either way, and nothing can be
    // undone. Settle it (never a repeated write) so sweeps stop re-reading it; the job's items stay failed.
    const r = await settle({ state: "FAILED_RETRYABLE", errorClass: "reconciled_gone" });
    if (!r) return { ok: false, reason: "Execution is still in flight or already settled." };
    return { ok: true, state: "FAILED_RETRYABLE", checked: 0 };
  }
  const isApplied = appliedCheck(moveType, labelId);
  const applied = metas.filter(isApplied).map((m) => m.id);
  const notApplied = metas.filter((m) => !isApplied(m)).map((m) => m.id);

  // A forward move counts as done as soon as anything moved (Undo must cover it); a reversal only when everything
  // still in the mailbox is back, so a half-finished Undo is retried rather than called finished.
  const forwardDone = forward && applied.length > 0;
  const reversalDone = !forward && notApplied.length === 0;
  if (!forwardDone && !reversalDone) {
    const r = await settle({ state: "FAILED_RETRYABLE", errorClass: applied.length > 0 ? "reconciled_partial_retry" : "reconciled_not_applied" });
    if (!r) return { ok: false, reason: "Execution is still in flight or already settled." };
    return { ok: true, state: "FAILED_RETRYABLE", checked: metas.length };
  }
  const inverse: TypedAction | null = moveType === "ARCHIVE_MESSAGE" ? ({ type: "UNARCHIVE_MESSAGE", params: { messageIds: applied, label } } as TypedAction)
    : moveType === "UNARCHIVE_MESSAGE" ? ({ type: "ARCHIVE_MESSAGE", params: { messageIds: applied, label } } as TypedAction)
      : moveType === "TRASH_MESSAGE" ? ({ type: "RESTORE_MESSAGE", params: { messageIds: applied } } as TypedAction)
        : ({ type: "TRASH_MESSAGE", params: { messageIds: applied } } as TypedAction);
  const r = await settle({
    state: "SUCCEEDED",
    errorClass: notApplied.length > 0 ? "reconciled_partial" : "reconciled_applied",
    result: { executedIds: applied, skipped: notApplied.map((id) => ({ id, reason: "not applied at Google (reconciled)" })), inverse },
    googleResourceRef: labelId ? { labelId, label } : byLabel ? null : { label },
  });
  if (!r) return { ok: false, reason: "Execution is still in flight or already settled." };
  if (exec.reversalOf) await repo.markReversed(user, exec.reversalOf, exec.id);
  else await repo.setProposalStatus(user, proposal.id, "EXECUTED"); // one proposal, one execution — as on the normal path
  return { ok: true, state: "SUCCEEDED", executedIds: applied, notApplied, labelId, reversalOf: exec.reversalOf };
}

export { repo as actionRepository };
