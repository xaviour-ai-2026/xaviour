/**
 * Durable store for action-security records: proposals, confirmations and the
 * idempotency/execution state machine.
 *
 * SYNCHRONOUS BY CONTRACT. Unlike the Phase 2 derived-state handles (which use
 * a write-behind queue), every method here commits inside its own tenant
 * transaction before returning: an authorization decision, a consumed
 * confirmation, an idempotency reservation or an external-call transition that
 * is not durable at the moment the caller proceeds would be a security defect.
 *
 * All access goes through the Phase 2 boundary (withTenantTransaction), so
 * FORCEd RLS applies; every read is additionally user-scoped, so a guessed id
 * belonging to another user inside the same tenant still resolves to null.
 */
import { withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "../identity";
import { redactForPersistence } from "../state/redaction";
import type { ActionType } from "./types";

export type ExecutionState =
  | "RESERVED"
  | "EXTERNAL_STARTED"
  | "SUCCEEDED"
  | "FAILED_RETRYABLE"
  | "FAILED_FINAL"
  | "UNKNOWN_NEEDS_RECONCILE";

export interface ProposalRecord {
  id: string;
  tenantId: string;
  userId: string;
  googleAccountId: string;
  actionType: ActionType;
  resourceType: string;
  resourceRefs: string[];
  params: Record<string, unknown>;
  policyDecision: string;
  confirmationRequired: boolean;
  origin: string;
  aiUsed: boolean;
  status: string;
  /** Audit evidence (redacted at write). Carries the draft body hash. */
  evidence: unknown[];
  createdAt: string;
  expiresAt: string;
}

export interface ConfirmationRecord {
  id: string;
  proposalId: string;
  actionType: ActionType;
  method: string;
  confirmedAt: string;
  expiresAt: string;
  consumedAt: string | null;
}

export interface ExecutionRecord {
  id: string;
  proposalId: string;
  actionType: ActionType;
  idempotencyKey: string;
  state: ExecutionState;
  result: Record<string, unknown> | null;
  errorClass: string | null;
  googleResourceRef: Record<string, unknown> | null;
  reversalOf: string | null;
  reversedBy: string | null;
  attempts: number;
  createdAt: string;
  completedAt: string | null;
  /** Post-write provider verification (0018): verified | unverified | ambiguous; null before verification ran. */
  verification: "verified" | "unverified" | "ambiguous" | null;
  verifiedAt: string | null;
}

const PROPOSAL_TTL_MS = 30 * 60 * 1000;      // a proposal the user never acts on goes stale
const CONFIRMATION_TTL_MS = 10 * 60 * 1000;  // confirmations are short-lived by design

const iso = (d: Date) => d.toISOString();
const rowIso = (v: Date | null | undefined) => (v ? v.toISOString() : null);

/* eslint-disable @typescript-eslint/no-explicit-any -- pg row shapes are dynamic */
const toProposal = (r: any): ProposalRecord => ({
  id: r.id, tenantId: r.tenant_id, userId: r.user_id, googleAccountId: r.google_account_id,
  actionType: r.action_type, resourceType: r.resource_type, resourceRefs: r.resource_refs ?? [],
  params: r.params ?? {}, policyDecision: r.policy_decision, confirmationRequired: r.confirmation_required,
  origin: r.origin, aiUsed: r.ai_used, status: r.status, evidence: r.evidence ?? [],
  createdAt: r.created_at.toISOString(), expiresAt: r.expires_at.toISOString(),
});
const toConfirmation = (r: any): ConfirmationRecord => ({
  id: r.id, proposalId: r.proposal_id, actionType: r.action_type, method: r.method,
  confirmedAt: r.confirmed_at.toISOString(), expiresAt: r.expires_at.toISOString(),
  consumedAt: rowIso(r.consumed_at),
});
const toExecution = (r: any): ExecutionRecord => ({
  id: r.id, proposalId: r.proposal_id, actionType: r.action_type, idempotencyKey: r.idempotency_key,
  state: r.state, result: r.result ?? null, errorClass: r.error_class ?? null,
  googleResourceRef: r.google_resource_ref ?? null, reversalOf: r.reversal_of ?? null,
  reversedBy: r.reversed_by ?? null, attempts: r.attempts,
  createdAt: r.created_at.toISOString(), completedAt: rowIso(r.completed_at),
  verification: r.verification ?? null, verifiedAt: rowIso(r.verified_at),
});
/* eslint-enable @typescript-eslint/no-explicit-any */

export interface CreateProposalInput {
  googleAccountId: string;
  actionType: ActionType;
  resourceType: string;
  resourceRefs: string[];
  params: Record<string, unknown>;
  policyDecision: string;
  confirmationRequired: boolean;
  origin: "user" | "ai_recommendation" | "system";
  aiUsed?: boolean;
  aiModel?: string | null;
  aiConfidence?: number | null;
  evidence?: unknown[];
}

export async function createProposal(user: AuthenticatedUser, input: CreateProposalInput): Promise<ProposalRecord> {
  // Params/evidence pass the Phase 2 redaction boundary: a proposal is audit
  // evidence, so credential-shaped values reject the write outright.
  const params = redactForPersistence(input.params);
  const evidence = redactForPersistence(input.evidence ?? []);
  return withTenantTransaction(user, async ({ client, tenantId, userId }) => {
    const r = await client.query(
      `INSERT INTO action_proposals (tenant_id, user_id, google_account_id, action_type, resource_type,
         resource_refs, params, policy_decision, confirmation_required, origin, ai_used, ai_model,
         ai_confidence, evidence, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [tenantId, userId, input.googleAccountId, input.actionType, input.resourceType,
       JSON.stringify(input.resourceRefs), JSON.stringify(params), input.policyDecision,
       input.confirmationRequired, input.origin, input.aiUsed ?? false, input.aiModel ?? null,
       input.aiConfidence ?? null, JSON.stringify(evidence), iso(new Date(Date.now() + PROPOSAL_TTL_MS))],
    );
    return toProposal(r.rows[0]);
  });
}

/** User-scoped read: another user's proposal id resolves to null, not a row. */
export async function getProposal(user: AuthenticatedUser, id: string): Promise<ProposalRecord | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null; // not a uuid → never touches the DB
  return withTenantTransaction(user, async ({ client, userId }) => {
    const r = await client.query(`SELECT * FROM action_proposals WHERE id = $1 AND user_id = $2`, [id, userId]);
    return r.rows[0] ? toProposal(r.rows[0]) : null;
  });
}

export async function setProposalStatus(user: AuthenticatedUser, id: string, status: string): Promise<void> {
  await withTenantTransaction(user, async ({ client, userId }) => {
    await client.query(`UPDATE action_proposals SET status = $1, updated_at = now() WHERE id = $2 AND user_id = $3`, [status, id, userId]);
  });
}

/**
 * Record an explicit confirmation for exactly one proposal. The partial unique
 * index guarantees at most one LIVE confirmation per proposal; the action type
 * is pinned here so a confirmation can never be re-pointed at another action.
 */
export async function createConfirmation(
  user: AuthenticatedUser,
  proposalId: string,
  actionType: ActionType,
  method: "explicit_ui" | "explicit_rule",
): Promise<ConfirmationRecord> {
  return withTenantTransaction(user, async ({ client, tenantId, userId }) => {
    const r = await client.query(
      `INSERT INTO action_confirmations (tenant_id, user_id, proposal_id, action_type, method, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [tenantId, userId, proposalId, actionType, method, iso(new Date(Date.now() + CONFIRMATION_TTL_MS))],
    );
    return toConfirmation(r.rows[0]);
  });
}

/** The live (unconsumed, unexpired) confirmation for a proposal, if any. */
export async function getLiveConfirmation(user: AuthenticatedUser, proposalId: string): Promise<ConfirmationRecord | null> {
  return withTenantTransaction(user, async ({ client, userId }) => {
    const r = await client.query(
      `SELECT * FROM action_confirmations
       WHERE proposal_id = $1 AND user_id = $2 AND consumed_at IS NULL AND expires_at > now()`,
      [proposalId, userId],
    );
    return r.rows[0] ? toConfirmation(r.rows[0]) : null;
  });
}

/**
 * Single-use consumption: the conditional UPDATE is the atomic claim, so a
 * replayed or concurrent execution attempt finds zero rows and is refused.
 */
export async function consumeConfirmation(
  user: AuthenticatedUser,
  confirmationId: string,
  executionId: string,
  expectedActionType: ActionType,
): Promise<boolean> {
  return withTenantTransaction(user, async ({ client, userId }) => {
    const r = await client.query(
      `UPDATE action_confirmations SET consumed_at = now(), consumed_by = $1
       WHERE id = $2 AND user_id = $3 AND action_type = $4
         AND consumed_at IS NULL AND expires_at > now()`,
      [executionId, confirmationId, userId, expectedActionType],
    );
    return (r.rowCount ?? 0) === 1;
  });
}

export type ReservationOutcome =
  | { status: "reserved"; execution: ExecutionRecord }
  | { status: "already_executed"; execution: ExecutionRecord }
  | { status: "duplicate_in_flight"; execution: ExecutionRecord }
  | { status: "needs_reconcile"; execution: ExecutionRecord }
  | { status: "failed_final"; execution: ExecutionRecord };

export interface ReserveInput {
  proposalId: string;
  googleAccountId: string;
  actionType: ActionType;
  idempotencyKey: string;
  confirmationId?: string | null;
  reversalOf?: string | null;
}

/**
 * Reserve the right to perform ONE external call for this idempotency key.
 * The unique index is the arbiter, so concurrent attempts cannot both win:
 *  - fresh key           → reserved (this caller owns the external call)
 *  - SUCCEEDED           → already_executed (prior result replayed, no call)
 *  - RESERVED            → duplicate_in_flight (another attempt owns it)
 *  - EXTERNAL_STARTED    → needs_reconcile (Google outcome unknown — NEVER repeat)
 *  - FAILED_RETRYABLE    → re-claimed atomically, attempts incremented
 *  - FAILED_FINAL        → failed_final (no silent replay)
 */
export async function reserveExecution(user: AuthenticatedUser, input: ReserveInput): Promise<ReservationOutcome> {
  return withTenantTransaction(user, async ({ client, tenantId, userId }) => {
    const inserted = await client.query(
      `INSERT INTO action_executions (tenant_id, user_id, google_account_id, proposal_id, action_type,
         idempotency_key, state, confirmation_id, reversal_of, attempts)
       VALUES ($1,$2,$3,$4,$5,$6,'RESERVED',$7,$8,1)
       ON CONFLICT (tenant_id, user_id, google_account_id, proposal_id, action_type, idempotency_key) DO NOTHING
       RETURNING *`,
      [tenantId, userId, input.googleAccountId, input.proposalId, input.actionType,
       input.idempotencyKey, input.confirmationId ?? null, input.reversalOf ?? null],
    );
    if (inserted.rows[0]) return { status: "reserved", execution: toExecution(inserted.rows[0]) };

    const existingQ = await client.query(
      `SELECT * FROM action_executions
       WHERE tenant_id=$1 AND user_id=$2 AND google_account_id=$3 AND proposal_id=$4
         AND action_type=$5 AND idempotency_key=$6`,
      [tenantId, userId, input.googleAccountId, input.proposalId, input.actionType, input.idempotencyKey],
    );
    const existing = toExecution(existingQ.rows[0]);

    switch (existing.state) {
      case "SUCCEEDED":
        return { status: "already_executed", execution: existing };
      case "FAILED_RETRYABLE": {
        // Atomic re-claim: only one retrier can move it out of FAILED_RETRYABLE.
        const claimed = await client.query(
          `UPDATE action_executions SET state='RESERVED', attempts = attempts + 1, updated_at = now()
           WHERE tenant_id=$1 AND id=$2 AND state='FAILED_RETRYABLE' RETURNING *`,
          [tenantId, existing.id],
        );
        return claimed.rows[0]
          ? { status: "reserved", execution: toExecution(claimed.rows[0]) }
          : { status: "duplicate_in_flight", execution: existing };
      }
      case "EXTERNAL_STARTED":
      case "UNKNOWN_NEEDS_RECONCILE":
        return { status: "needs_reconcile", execution: existing };
      case "FAILED_FINAL":
        return { status: "failed_final", execution: existing };
      default:
        return { status: "duplicate_in_flight", execution: existing };
    }
  });
}

/** Commit the "we are about to call Google" fact BEFORE the call happens. */
export async function markExternalStarted(user: AuthenticatedUser, executionId: string): Promise<void> {
  await withTenantTransaction(user, async ({ client, userId }) => {
    await client.query(
      `UPDATE action_executions SET state='EXTERNAL_STARTED', external_started_at = now(), updated_at = now()
       WHERE id=$1 AND user_id=$2 AND state='RESERVED'`,
      [executionId, userId],
    );
  });
}

export interface CompleteInput {
  state: Exclude<ExecutionState, "RESERVED" | "EXTERNAL_STARTED">;
  result?: Record<string, unknown> | null;
  errorClass?: string | null;
  googleResourceRef?: Record<string, unknown> | null;
}

export async function completeExecution(user: AuthenticatedUser, executionId: string, input: CompleteInput): Promise<ExecutionRecord> {
  const result = input.result ? redactForPersistence(input.result) : null;
  const ref = input.googleResourceRef ? redactForPersistence(input.googleResourceRef) : null;
  return withTenantTransaction(user, async ({ client, userId }) => {
    const r = await client.query(
      `UPDATE action_executions SET state=$1, result=$2, error_class=$3, google_resource_ref=$4,
         completed_at = now(), updated_at = now()
       WHERE id=$5 AND user_id=$6
         AND state IN ('RESERVED','EXTERNAL_STARTED') RETURNING *`,
      [input.state, result ? JSON.stringify(result) : null, input.errorClass ?? null,
       ref ? JSON.stringify(ref) : null, executionId, userId],
    );
    // No row means the execution had already reached a terminal state: keep
    // the first outcome rather than overwriting settled history.
    if (!r.rows[0]) {
      const cur = await client.query(`SELECT * FROM action_executions WHERE id=$1 AND user_id=$2`, [executionId, userId]);
      return toExecution(cur.rows[0]);
    }
    return toExecution(r.rows[0]);
  });
}

/**
 * Reconcile (Phase C): the ONLY way out of UNKNOWN_NEEDS_RECONCILE — and out of an EXTERNAL_STARTED whose
 * owner died mid-call (older than `staleAfterSeconds`) — and only into the two states the verified Google
 * outcome allows: SUCCEEDED (the effect is there) or FAILED_RETRYABLE (it is not). Guarded on the current
 * state, so a settled execution can never be rewritten and a live call is never taken over.
 */
export async function resolveUnknownExecution(
  user: AuthenticatedUser,
  executionId: string,
  input: { state: "SUCCEEDED" | "FAILED_RETRYABLE"; result?: Record<string, unknown> | null; googleResourceRef?: Record<string, unknown> | null; errorClass: string; staleAfterSeconds: number },
): Promise<ExecutionRecord | null> {
  const result = input.result ? redactForPersistence(input.result) : null;
  const ref = input.googleResourceRef ? redactForPersistence(input.googleResourceRef) : null;
  return withTenantTransaction(user, async ({ client, userId }) => {
    const r = await client.query(
      `UPDATE action_executions SET state=$1, result=COALESCE($2, result), google_resource_ref=COALESCE($3, google_resource_ref),
         error_class=$4, completed_at = now(), updated_at = now(),
         -- Reconcile IS a live-state verification (0018): a settled success is verified; anything else is no longer "ambiguous".
         verification = CASE WHEN $1='SUCCEEDED' THEN 'verified' ELSE NULL END,
         verified_at = CASE WHEN $1='SUCCEEDED' THEN now() ELSE verified_at END
       WHERE id=$5 AND user_id=$6
         AND (state='UNKNOWN_NEEDS_RECONCILE'
              OR (state='EXTERNAL_STARTED' AND external_started_at < now() - make_interval(secs => $7)))
       RETURNING *`,
      [input.state, result ? JSON.stringify(result) : null, ref ? JSON.stringify(ref) : null, input.errorClass, executionId, userId, input.staleAfterSeconds],
    );
    return r.rows[0] ? toExecution(r.rows[0]) : null;
  });
}

/** Post-write verification result (verify.ts). `verified` also stamps verified_at; a verified row is never downgraded. */
export async function recordVerification(user: AuthenticatedUser, executionId: string, verification: "verified" | "unverified" | "ambiguous"): Promise<void> {
  await withTenantTransaction(user, async ({ client, userId }) => {
    await client.query(
      `UPDATE action_executions SET verification=$1, verified_at=CASE WHEN $1='verified' THEN now() ELSE verified_at END, updated_at=now()
       WHERE id=$2 AND user_id=$3 AND (verification IS NULL OR verification <> 'verified')`,
      [verification, executionId, userId],
    );
  });
}

/**
 * Verification found the mailbox NOT in the state Gmail accepted: send a SUCCEEDED execution back to
 * UNKNOWN_NEEDS_RECONCILE so the existing reconcile path settles it from live state. Only an unreversed
 * success can go back; everything else is left alone.
 */
export async function markSucceededForReconcile(user: AuthenticatedUser, executionId: string, errorClass: string): Promise<boolean> {
  return withTenantTransaction(user, async ({ client, userId }) => {
    const r = await client.query(
      `UPDATE action_executions SET state='UNKNOWN_NEEDS_RECONCILE', error_class=$1, updated_at=now()
       WHERE id=$2 AND user_id=$3 AND state='SUCCEEDED' AND reversed_by IS NULL`,
      [errorClass, executionId, userId],
    );
    return (r.rowCount ?? 0) === 1;
  });
}

// Release 111: the three recovery lists below cover Trash and Restore as well as archive and unarchive, so a cleanup
// that moved mail to Trash is recovered, reconciled and undone by exactly the same machinery.
/** Mail executions on this account whose outcome is still unknown and old enough that no caller owns them (boot/scheduler sweep). */
export async function listStaleUnknownMailExecutions(user: AuthenticatedUser, googleAccountId: string, olderThanSeconds: number, limit: number): Promise<ExecutionRecord[]> {
  return withTenantTransaction(user, async ({ client, userId }) => {
    const r = await client.query(
      `SELECT * FROM action_executions
       WHERE user_id=$1 AND google_account_id=$2 AND action_type IN ('ARCHIVE_MESSAGE','UNARCHIVE_MESSAGE','TRASH_MESSAGE','RESTORE_MESSAGE')
         AND ((state='UNKNOWN_NEEDS_RECONCILE' AND updated_at < now() - make_interval(secs => $3))
              OR (state='EXTERNAL_STARTED' AND external_started_at < now() - make_interval(secs => $3)))
       ORDER BY created_at LIMIT $4`,
      [userId, googleAccountId, olderThanSeconds, limit],
    );
    return r.rows.map(toExecution);
  });
}

/** Successful mail executions never verified against live state (re-read failed, or they predate 0018). */
export async function listUnverifiedMailExecutions(user: AuthenticatedUser, googleAccountId: string, sinceIso: string, limit: number): Promise<ExecutionRecord[]> {
  return withTenantTransaction(user, async ({ client, userId }) => {
    const r = await client.query(
      `SELECT * FROM action_executions
       WHERE user_id=$1 AND google_account_id=$2 AND action_type IN ('ARCHIVE_MESSAGE','UNARCHIVE_MESSAGE','TRASH_MESSAGE','RESTORE_MESSAGE')
         AND state='SUCCEEDED' AND reversed_by IS NULL AND (verification IS NULL OR verification='unverified') AND created_at >= $3
       ORDER BY created_at LIMIT $4`,
      [userId, googleAccountId, sinceIso, limit],
    );
    return r.rows.map(toExecution);
  });
}

/** A mail execution the Tidy recovery sweep must look at, with the ids its proposal targeted. */
export interface UnsettledMailExecution {
  execution: ExecutionRecord;
  /** The proposal's target ids (for a reversal: the ARCHIVE it reverses; the inverse ids come from the original). */
  proposalMessageIds: string[];
  /** EXTERNAL_STARTED younger than the stale window: a live call may still own it — wait, never touch. */
  inFlight: boolean;
  /** SUCCEEDED but no audit row points at it (crash between Gmail and the audit write). */
  orphan: boolean;
}

/**
 * Archive/unarchive executions on one account since `sinceIso` that need recovery: outcome unknown,
 * started-and-never-finished, or succeeded without an audit row. Tenant RLS + user scope as everywhere.
 */
export async function listUnsettledMailExecutions(user: AuthenticatedUser, googleAccountId: string, sinceIso: string, staleAfterSeconds: number): Promise<UnsettledMailExecution[]> {
  return withTenantTransaction(user, async ({ client, userId }) => {
    const r = await client.query(
      `SELECT e.*, p.params AS proposal_params,
              (e.state='EXTERNAL_STARTED' AND e.external_started_at >= now() - make_interval(secs => $4)) AS in_flight,
              (e.state='SUCCEEDED') AS orphan
       FROM action_executions e
       JOIN action_proposals p ON p.tenant_id = e.tenant_id AND p.id = e.proposal_id
       WHERE e.user_id=$1 AND e.google_account_id=$2 AND e.created_at >= $3
         AND e.action_type IN ('ARCHIVE_MESSAGE','UNARCHIVE_MESSAGE','TRASH_MESSAGE','RESTORE_MESSAGE')
         AND (e.state IN ('UNKNOWN_NEEDS_RECONCILE','EXTERNAL_STARTED')
              OR (e.state='SUCCEEDED' AND NOT EXISTS (
                    SELECT 1 FROM action_audit a WHERE a.tenant_id = e.tenant_id AND a.execution_id = e.id)))
       ORDER BY e.created_at`,
      [userId, googleAccountId, sinceIso, staleAfterSeconds],
    );
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any -- pg row */
    return r.rows.map((row: any) => ({
      execution: toExecution(row),
      proposalMessageIds: Array.isArray(row.proposal_params?.messageIds) ? (row.proposal_params.messageIds as string[]) : [],
      inFlight: row.in_flight === true,
      orphan: row.orphan === true,
    }));
  });
}

export async function getExecution(user: AuthenticatedUser, id: string): Promise<ExecutionRecord | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  return withTenantTransaction(user, async ({ client, userId }) => {
    const r = await client.query(`SELECT * FROM action_executions WHERE id=$1 AND user_id=$2`, [id, userId]);
    return r.rows[0] ? toExecution(r.rows[0]) : null;
  });
}

/** Link an undo execution back to the one it reversed (audit linkage). */
export async function markReversed(user: AuthenticatedUser, originalExecutionId: string, reversalExecutionId: string): Promise<void> {
  await withTenantTransaction(user, async ({ client, userId }) => {
    await client.query(
      `UPDATE action_executions SET reversed_by=$1, updated_at=now() WHERE id=$2 AND user_id=$3`,
      [reversalExecutionId, originalExecutionId, userId],
    );
  });
}

/**
 * Gmail follow-through (vnext/gmailFollow.ts): the archive and mark-read steps of one card's LATEST close that changed
 * something in Gmail and have not been reversed yet, oldest first. This is what makes Undo exact after a restart: the
 * record lives here, not in the process.
 *   - The card is named by its durable key (a UUID), never by its in-memory number (sit-N is dealt again on every
 *     rebuild, so it could name a different card later). Anything that is not a UUID matches nothing.
 *   - Each close stamps its steps with one time ("…vnext:follow:<card key>:<time>:<step>"). Only the newest close is
 *     returned: an earlier close of the same card that was never undone stays as the user left it.
 */
export async function listFollowExecutions(user: AuthenticatedUser, cardKey: string): Promise<string[]> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cardKey)) return [];
  const mark = `:c:vnext:follow:${cardKey}:`;
  return withTenantTransaction(user, async ({ client, userId }) => {
    const r = await client.query(
      `SELECT id, idempotency_key AS key,
              (state='SUCCEEDED' AND reversed_by IS NULL
               AND jsonb_array_length(CASE WHEN jsonb_typeof(result -> 'executedIds') = 'array' THEN result -> 'executedIds' ELSE '[]'::jsonb END) > 0) AS open
         FROM action_executions
        WHERE user_id=$1 AND idempotency_key LIKE $2 AND reversal_of IS NULL AND action_type IN ('ARCHIVE_MESSAGE','MARK_READ')
        ORDER BY created_at, id`,
      [userId, `%${mark}%`],
    );
    // The time each step was stamped with; the newest close is the one with the highest.
    const rows = (r.rows as { id: string; key: string; open: boolean }[]).map((x) => ({ ...x, at: Number(x.key.slice(x.key.indexOf(mark) + mark.length).split(":")[0]) })).filter((x) => Number.isFinite(x.at));
    const newest = Math.max(...rows.map((x) => x.at));
    return rows.filter((x) => x.open && x.at === newest).map((x) => x.id);
  });
}

export async function listExecutionsForProposal(user: AuthenticatedUser, proposalId: string): Promise<ExecutionRecord[]> {
  return withTenantTransaction(user, async ({ client, userId }) => {
    const r = await client.query(
      `SELECT * FROM action_executions WHERE proposal_id=$1 AND user_id=$2 ORDER BY created_at`,
      [proposalId, userId],
    );
    return r.rows.map(toExecution);
  });
}

/** This user's outbound executions (any account) in the last `hours` that may have reached Google: every state but a failure. */
export async function countRecentOutbound(user: AuthenticatedUser, types: ActionType[], hours: number): Promise<number> {
  return withTenantTransaction(user, async ({ client, userId }) => {
    const r = await client.query(
      `SELECT count(*)::int AS n FROM action_executions
        WHERE user_id=$1 AND action_type = ANY($2) AND state NOT IN ('FAILED_FINAL', 'FAILED_RETRYABLE') AND reversal_of IS NULL
          AND created_at > now() - make_interval(hours => $3)`,
      [userId, types, hours],
    );
    return r.rows[0]?.n ?? 0;
  });
}
