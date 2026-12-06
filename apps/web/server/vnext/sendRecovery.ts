/**
 * The RecoveryPort over durable state and the EXISTING action engine (vnext/src/api/recoveryPort.ts is the contract).
 * For each unresolved send the user answered about ("I checked Sent: it was / was not sent"):
 *   1. the engine's own records are read first: a SUCCEEDED execution means it WAS sent, whatever the user says (the
 *      record wins, the user is told); an execution started in the last STALE_EXTERNAL_SECONDS may still be running
 *      in another process, so the answer is refused for now (SEND_IN_PROGRESS);
 *   2. ONE atomic update settles the write-ahead record (PgStateStore.resolveSendByUser): only a record still
 *      unresolved and not claimed by a live process; exactly one answer wins, a second one is refused (ALREADY_RESOLVED);
 *   3. the engine's unknown execution is settled the same way (resolveUnknownExecution, guarded on its state) and an
 *      executed proposal is marked EXECUTED, so the engine never offers that attempt again. A "not sent" answer leaves
 *      the old proposal unusable: its confirmation was consumed or expired, and a new approval always creates a NEW
 *      write-ahead record and NEW proposals (the finished record never stands in for a new send).
 * Nothing here calls the engine's execute: an answer never sends.
 */
import { randomUUID } from "node:crypto";
import type { RecoveryPort } from "../../../../vnext/src/api/recoveryPort.ts";
import type { SendOutcome, SentAnswer } from "../../../../vnext/src/sendRecovery.ts";
import type { DurableSend } from "../../../../vnext/src/state/durable.ts";
import type { PgStateStore } from "../../../../vnext/src/state/pgStateStore.ts";
import type { IdMap } from "../../../../vnext/src/state/durable.ts";
import type { Sys } from "../../../../vnext/src/system.ts";
import type { SendRecord } from "../../../../vnext/src/types.ts";
import { STALE_EXTERNAL_SECONDS } from "../actions/engine";
import { getProposal, listExecutionsForProposal, resolveUnknownExecution, setProposalStatus, type ExecutionRecord } from "../actions/repository";
import { withTenantTransaction } from "../db";
import { resolveDefaultAccountContext } from "../google/accountContext";
import { getDraft, getThreadSendEvidence } from "../google/gmail";
import type { AuthenticatedUser } from "../identity";
import { PgStateStore as Store } from "../../../../vnext/src/state/pgStateStore.ts";

const OWNER = `vnext-recover-${process.pid}-${randomUUID().slice(0, 8)}`;

/** The engine's records, read and settled. Injected so the rules are testable without a database. */
export interface RecoveryEngine {
  listExecutionsForProposal: typeof listExecutionsForProposal;
  resolveUnknownExecution: typeof resolveUnknownExecution;
  setProposalStatus: typeof setProposalStatus;
  /** What Gmail itself shows for one send (see classifySendEvidence). `after`: when the engine started that send. */
  gmailSendEvidence(user: AuthenticatedUser, send: { sendProposalId: string; draftProposalId: string | null }, after: number): Promise<SendEvidence>;
}

/**
 * Gmail's evidence about one send. Gmail gives a sent draft a NEW message id and a NEW Message-ID header but keeps its
 * thread (observed in the V4 e2e run, 26 Oct), so evidence is read from the thread:
 *   sent         POSITIVE: exactly one message in that thread carries SENT (not DRAFT), arrived at or after the send
 *                started, and is addressed to exactly the draft's recipients
 *   not_sent     POSITIVE: the exact reviewed revision is still a draft (drafts.send consumes the draft it sends)
 *   unconfirmed  anything else: the draft gone with no match (deleted by hand?), or more than one candidate
 *   unavailable  Gmail could not be asked
 * A missing draft alone is never read as "sent".
 */
export type SendEvidence = "sent" | "not_sent" | "unconfirmed" | "unavailable";
export function classifySendEvidence(
  expect: { draftMessageId: string; recipients: string[]; after: number },
  draft: { messageId: string } | null,
  thread: { labelIds: string[]; internalDate: number; recipients: string[] }[],
): SendEvidence {
  const want = [...new Set(expect.recipients.map((r) => r.toLowerCase()))].sort().join(",");
  const matches = thread.filter((m) => m.labelIds.includes("SENT") && !m.labelIds.includes("DRAFT") && m.internalDate >= expect.after && want !== "" && [...new Set(m.recipients)].sort().join(",") === want);
  if (matches.length === 1) return "sent";
  if (matches.length === 0 && draft && draft.messageId === expect.draftMessageId) return "not_sent";
  return "unconfirmed";
}
// Gmail's internalDate is whole seconds and the engine's clock is not Gmail's: a small allowance before the start.
const CLOCK_SLACK_MS = 5000;
async function gmailSendEvidence(user: AuthenticatedUser, send: { sendProposalId: string; draftProposalId: string | null }, after: number): Promise<SendEvidence> {
  try {
    const [p, d] = await Promise.all([getProposal(user, send.sendProposalId), send.draftProposalId ? getProposal(user, send.draftProposalId) : null]);
    const str = (k: string) => (typeof p?.params[k] === "string" && p.params[k] ? (p.params[k] as string) : null);
    const list = (k: string) => (Array.isArray(d?.params[k]) ? (d!.params[k] as unknown[]).filter((x): x is string => typeof x === "string") : []);
    const draftId = str("draftId"), draftMessageId = str("messageId"), threadId = str("threadId");
    const recipients = [...list("to"), ...list("cc")];
    const ctx = await resolveDefaultAccountContext(user);
    if (!p || !draftId || !draftMessageId || !threadId || !recipients.length || !ctx || ctx.account.id !== p.googleAccountId) return "unavailable";
    const [draft, thread] = await Promise.all([getDraft(ctx, draftId), getThreadSendEvidence(ctx, threadId)]);
    return classifySendEvidence({ draftMessageId, recipients, after: after - CLOCK_SLACK_MS }, draft, thread);
  } catch (err) {
    console.warn(`[vnext] recovery: Gmail evidence check failed: ${err instanceof Error ? err.name : typeof err}`);
    return "unavailable";
  }
}
export const RECOVERY_ENGINE: RecoveryEngine = { listExecutionsForProposal, resolveUnknownExecution, setProposalStatus, gmailSendEvidence };

/** The durable records, read and settled. */
export interface RecoveryStore {
  loadSends: PgStateStore["loadSends"];
  /** GMAIL_VERIFIED_SENT: settled by Gmail's evidence, not the user's word (the record says which). */
  resolveSendByUser(id: string, answer: "WAS_SENT" | "WAS_NOT_SENT" | "GMAIL_VERIFIED_SENT"): Promise<DurableSend | null>;
}

export const pgRecoveryStore = (user: AuthenticatedUser): RecoveryStore => {
  const withStore = <T>(fn: (s: Store) => Promise<T>) => withTenantTransaction(user, ({ client }) => fn(new Store(client, { tenantId: user.tenantId, userId: user.userId })));
  return { loadSends: () => withStore((s) => s.loadSends()), resolveSendByUser: (id, answer) => withStore((s) => s.resolveSendByUser(id, answer, OWNER)) };
};

/**
 * Which durable record a ledger entry is. Restored after a restart, the entry's decisionId IS the durable id
 * (durable.ts restoreSends); made in this process, it is matched by what the write-ahead record is keyed on: the
 * anchor (as stored) and the approved content hash.
 */
export type DurableKey = (s: SendRecord) => { anchorEventId: string; contentHash: string } | null;
export const durableKeyOf = (sys: Sys, ids: IdMap): DurableKey => (s) => {
  const decision = sys.decisions.find((d) => d.id === s.decisionId);
  const anchor = ids.toDurable.get(s.anchorEventId);
  return decision && anchor ? { anchorEventId: anchor, contentHash: decision.contentHash } : null;
};
const rowOf = (rows: DurableSend[], s: SendRecord, keyOf: DurableKey): DurableSend | undefined => {
  const byId = rows.find((r) => r.id === s.decisionId);
  if (byId) return byId;
  const k = keyOf(s);
  return k ? rows.find((r) => r.anchorEventId === k.anchorEventId && r.contentHash === k.contentHash && (r.status === "unknown" || r.status === "sending")) : undefined;
};

export function recoveryPort(user: AuthenticatedUser, store: RecoveryStore, keyOf: DurableKey, engine: RecoveryEngine = RECOVERY_ENGINE, nowMs: () => number = Date.now): RecoveryPort {
  return {
    async resolve(_situationId, sends, answer: SentAnswer) {
      const outcomes: SendOutcome[] = [];
      const refused: { id: string; reason: string }[] = [];
      const rows = await store.loadSends();
      for (const s of sends) {
        const row = rowOf(rows, s, keyOf);
        if (!row || (row.status !== "unknown" && row.status !== "sending")) { refused.push({ id: s.id, reason: "ALREADY_RESOLVED" }); continue; }
        // 1. The engine's record first. It can prove a send; it can also show one still in flight.
        let as: SendOutcome["as"] = answer === "checked_sent" ? "executed" : "failed";
        let execs: ExecutionRecord[] = [];
        if (row.sendProposalId) {
          try { execs = await engine.listExecutionsForProposal(user, row.sendProposalId); }
          catch (err) { console.warn(`[vnext] recovery: engine read failed: ${err instanceof Error ? err.name : typeof err}`); refused.push({ id: s.id, reason: "ENGINE_UNAVAILABLE" }); continue; }
          if (execs.some((e) => e.state === "SUCCEEDED")) as = "executed";
          if (execs.some((e) => e.state === "EXTERNAL_STARTED" && nowMs() - Date.parse(e.createdAt) < STALE_EXTERNAL_SECONDS * 1000)) { refused.push({ id: s.id, reason: "SEND_IN_PROGRESS" }); continue; }
        }
        // 1b. "Not sent" is the answer that allows a new send, so a wrong one would deliver twice: it is accepted only
        // with Gmail's positive evidence (the reviewed revision still a draft). Positive evidence of a send keeps it
        // as sent; anything inconclusive leaves the record unknown (no retry possible) until Gmail can tell.
        let gmailSent = false;
        if (as === "failed" && row.sendProposalId) {
          // Started = the engine's first attempt; with no attempt on record nothing can have left (never "sent").
          const started = execs.length ? Math.min(...execs.map((e) => Date.parse(e.createdAt))) : Number.POSITIVE_INFINITY;
          const evidence = await engine.gmailSendEvidence(user, { sendProposalId: row.sendProposalId, draftProposalId: row.draftProposalId }, started);
          if (evidence === "unavailable") { refused.push({ id: s.id, reason: "GMAIL_UNAVAILABLE" }); continue; }
          if (evidence === "unconfirmed") { refused.push({ id: s.id, reason: "GMAIL_UNCONFIRMED" }); continue; }
          if (evidence === "sent") { as = "executed"; gmailSent = true; }
        }
        // 2. One atomic write decides; a live claim or a concurrent answer loses here.
        const settled = await store.resolveSendByUser(row.id, gmailSent ? "GMAIL_VERIFIED_SENT" : as === "executed" ? "WAS_SENT" : "WAS_NOT_SENT");
        if (!settled) { refused.push({ id: s.id, reason: row.claimUntil && Date.parse(row.claimUntil) > nowMs() ? "SEND_IN_PROGRESS" : "ALREADY_RESOLVED" }); continue; }
        if (as === "executed" && answer === "checked_not_sent") refused.push({ id: s.id, reason: gmailSent ? "GMAIL_SHOWS_SENT" : "ENGINE_RECORD_SENT" });
        // 3. The engine's own record, so it agrees with ours (guarded on its state; never a re-execution).
        try {
          for (const e of execs.filter((x) => x.state === "UNKNOWN_NEEDS_RECONCILE" || x.state === "EXTERNAL_STARTED")) {
            await engine.resolveUnknownExecution(user, e.id, { state: as === "executed" ? "SUCCEEDED" : "FAILED_RETRYABLE", errorClass: gmailSent ? "gmail_verified_sent" : as === "executed" ? "user_checked_sent" : "user_checked_not_sent", staleAfterSeconds: STALE_EXTERNAL_SECONDS, ...(as === "executed" && settled.sentMessageId ? { googleResourceRef: { messageId: settled.sentMessageId } } : {}) });
          }
          // Executed: the engine refuses that proposal from now on. Not sent: marked closed, so the audit trail says why
          // it is never confirmed again (vNext only ever proposes afresh after a closed record).
          if (row.sendProposalId) await engine.setProposalStatus(user, row.sendProposalId, as === "executed" ? "EXECUTED" : "CLOSED_NOT_SENT");
        } catch (err) {
          console.warn(`[vnext] recovery: engine settle deferred: ${err instanceof Error ? err.name : typeof err}`); // ours is settled; the engine's record is reconciled by its own sweep
        }
        outcomes.push({ id: s.id, as });
      }
      return { outcomes, refused };
    },
  };
}
