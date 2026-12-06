/**
 * Post-write provider verification (Auto Handle reliability pass, 2026-10-06).
 *
 * Gmail accepting a batchModify is not proof the mailbox changed. After an ARCHIVE_MESSAGE or
 * UNARCHIVE_MESSAGE execution reaches SUCCEEDED, this re-reads bounded metadata for exactly the ids
 * the execution claims and records what the mailbox actually shows:
 *   verified    every executed id is in the expected state (archive: out of INBOX and carrying the
 *               Xaviour label; unarchive: back in INBOX without the label)
 *   ambiguous   at least one id is NOT in the expected state, or vanished → the execution goes back to
 *               UNKNOWN_NEEDS_RECONCILE and the existing reconcile path settles it from live state
 *   unverified  the re-read itself failed (transport / quota) after one bounded retry → nothing is
 *               claimed; the Tidy recovery sweep re-verifies later
 * Metadata only, never bodies; never a repeated write; never an unbounded loop.
 */
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountContext } from "../google/accountContext";
import { fetchMetadataBatch, findLabelId } from "../google/gmail";
import * as repo from "./repository";
import type { ExecutionRecord } from "./repository";

export type Verification = "verified" | "unverified" | "ambiguous";
export interface VerifyOutcome { verification: Verification; applied: string[]; notApplied: string[]; missing: string[] }

/** Readers injected by tests; production uses the Gmail client. */
export interface VerifyDeps {
  labelId: (ctx: GoogleAccountContext, name: string) => Promise<string | undefined>;
  metadata: (ctx: GoogleAccountContext, ids: string[], myEmail: string) => Promise<{ id: string; inInbox: boolean; labelIds: string[] }[]>;
  sleep?: (ms: number) => Promise<void>;
  /** Persistence seams (default: repository). Tests record in memory. */
  record?: typeof repo.recordVerification;
  markForReconcile?: typeof repo.markSucceededForReconcile;
}
const REAL: VerifyDeps = { labelId: findLabelId, metadata: fetchMetadataBatch };
const RETRY_WAIT_MS = 2_000;
/** Verification never reads more than this per execution (a Tidy batch is ≤50; manual jobs are chunked to 50 too). */
export const VERIFY_MAX_IDS = 200;

export const isArchiveApplied = (m: { inInbox: boolean; labelIds: string[] }, labelId: string | undefined) => !m.inInbox && Boolean(labelId) && m.labelIds.includes(labelId!);
/** Release 111. Trash applied = Gmail shows the message in Trash. Restore applied = out of Trash and back in the inbox. */
export const isTrashApplied = (m: { labelIds: string[] }) => m.labelIds.includes("TRASH");
export const isRestoreApplied = (m: { inInbox: boolean; labelIds: string[] }) => m.inInbox && !m.labelIds.includes("TRASH");
/** The four actions that move mail and can be checked against live label state. */
export const MAIL_MOVES = ["ARCHIVE_MESSAGE", "UNARCHIVE_MESSAGE", "TRASH_MESSAGE", "RESTORE_MESSAGE"] as const;
export type MailMove = (typeof MAIL_MOVES)[number];
export const isMailMove = (t: string): t is MailMove => (MAIL_MOVES as readonly string[]).includes(t);
/** Has this action taken effect on this message, by Gmail's own labels? (labelId: the Xaviour label, archive only.) */
export const appliedCheck = (type: MailMove, labelId: string | undefined) => (m: { inInbox: boolean; labelIds: string[] }): boolean =>
  type === "ARCHIVE_MESSAGE" ? isArchiveApplied(m, labelId) : type === "UNARCHIVE_MESSAGE" ? isUnarchiveApplied(m, labelId) : type === "TRASH_MESSAGE" ? isTrashApplied(m) : isRestoreApplied(m);
export const isUnarchiveApplied = (m: { inInbox: boolean; labelIds: string[] }, labelId: string | undefined) => m.inInbox && !(labelId && m.labelIds.includes(labelId));

/**
 * Verify one SUCCEEDED mail execution against live metadata and persist the result. Returns the
 * outcome, or null when the execution is not verifiable (wrong type/state). Safe to call again: a
 * verified execution is not re-read.
 */
export async function verifyExecution(user: AuthenticatedUser, ctx: GoogleAccountContext, exec: ExecutionRecord, deps: VerifyDeps = REAL): Promise<VerifyOutcome | null> {
  if (exec.state !== "SUCCEEDED") return null;
  if (!isMailMove(exec.actionType)) return null;
  if (exec.verification === "verified") return { verification: "verified", applied: executedIdsOf(exec), notApplied: [], missing: [] };
  const record = deps.record ?? repo.recordVerification;
  const markForReconcile = deps.markForReconcile ?? repo.markSucceededForReconcile;
  const ids = executedIdsOf(exec).slice(0, VERIFY_MAX_IDS);
  const label = typeof exec.googleResourceRef?.label === "string" ? exec.googleResourceRef.label : undefined;
  if (ids.length === 0) {
    await record(user, exec.id, "verified");
    return { verification: "verified", applied: [], notApplied: [], missing: [] };
  }
  let metas: { id: string; inInbox: boolean; labelIds: string[] }[] | null = null;
  let labelId: string | undefined;
  for (let attempt = 0; attempt < 2 && metas === null; attempt++) {
    try {
      // Trash and Restore are judged by Gmail's own TRASH/INBOX labels: there is no Xaviour label to look up.
      const byLabel = exec.actionType === "ARCHIVE_MESSAGE" || exec.actionType === "UNARCHIVE_MESSAGE";
      labelId = !byLabel ? undefined : typeof exec.googleResourceRef?.labelId === "string" ? exec.googleResourceRef.labelId : label ? await deps.labelId(ctx, label) : undefined;
      metas = await deps.metadata(ctx, ids, ctx.account.email);
    } catch {
      if (attempt === 0) await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(RETRY_WAIT_MS);
    }
  }
  if (metas === null) {
    await record(user, exec.id, "unverified");
    return { verification: "unverified", applied: [], notApplied: [], missing: [] };
  }
  const applied = appliedCheck(exec.actionType, labelId);
  const byId = new Map(metas.map((m) => [m.id, m]));
  const ok: string[] = []; const bad: string[] = []; const missing: string[] = [];
  for (const id of ids) {
    const m = byId.get(id);
    if (!m) missing.push(id);
    else if (applied(m)) ok.push(id);
    else bad.push(id);
  }
  if (bad.length === 0 && missing.length === 0) {
    await record(user, exec.id, "verified");
    return { verification: "verified", applied: ok, notApplied: [], missing: [] };
  }
  // Not what Gmail accepted: hand it to reconcile, which settles from live state (never a repeated write).
  await record(user, exec.id, "ambiguous");
  await markForReconcile(user, exec.id, "verify_ambiguous");
  return { verification: "ambiguous", applied: ok, notApplied: bad, missing };
}

export const executedIdsOf = (exec: ExecutionRecord): string[] => {
  const v = (exec.result as { executedIds?: unknown } | null)?.executedIds;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
};
