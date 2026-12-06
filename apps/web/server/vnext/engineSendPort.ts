/**
 * vNext's SendPort over the EXISTING action engine (server/actions/engine.ts). There is no second Gmail write path:
 *   draft  = the engine's CREATE_DRAFT, recipients re-validated inside the engine against the thread's trusted headers
 *   send   = the engine's SEND_EMAIL bound to that draft's revision, behind an explicit confirmation record it consumes
 * Origin "user" is the server's: vNext only builds a plan after authorizeApproval verified the human decision (exact
 * proposal, context and content hash). Idempotency keys come from that decision's id, never from a client.
 * A durable write-ahead journal (the proposed 0017 vnext_send_decisions) is required: proposal ids are written before
 * each engine step, so a restart resumes by READING the engine's execution records (succeeded: sent; started or
 * unknown: on hold; failed: nothing sent; none: never started) and never re-executes or re-proposes a started send.
 * Without a journal the port is not durable and vNext refuses to send at all.
 */
import { confirm, execute, propose } from "../actions/engine";
import { listExecutionsForProposal, type ExecutionRecord } from "../actions/repository";
import type { AuthenticatedUser } from "../identity";
import type { DraftOutcome, SendOutcome, SendPlan, SendPort } from "../../../../vnext/src/api/sendPort.ts";

export interface EngineFns {
  propose: typeof propose; confirm: typeof confirm; execute: typeof execute;
  listExecutionsForProposal: typeof listExecutionsForProposal;
}
export const ENGINE: EngineFns = { propose, confirm, execute, listExecutionsForProposal };

export type JournalStatus = "authorized" | "draft_created" | "sending" | "executed" | "unknown" | "failed";
export interface JournalSend { id: string; status: JournalStatus; draftProposalId: string | null; sendProposalId: string | null }
/** The durable write-ahead record of sends (PgStateStore.beginSend / updateSend once 0017 is applied). */
export interface SendJournal {
  begin(plan: SendPlan): Promise<JournalSend>;
  /** Claim (or renew) the record for this process. False: another process is driving it. */
  claim(id: string): Promise<boolean>;
  /** Written only while this process holds the claim; false otherwise (the caller then stops: never a second send). */
  update(id: string, change: { status?: JournalStatus; draftProposalId?: string; sendProposalId?: string; sentMessageId?: string; reason?: string }): Promise<boolean>;
}

const keyOf = (plan: SendPlan, step: "draft" | "send") => `vnext:${plan.decisionId}:${step}`;
const reasonOf = (r: { outcome?: string; status?: string }) => String(r.outcome ?? r.status ?? "FAILED").toUpperCase().replace(/[^A-Z_]/g, "_").slice(0, 40);
const ref = (e: ExecutionRecord | { googleResourceRef: Record<string, unknown> | null }) => (e.googleResourceRef ?? {}) as { draftId?: string; messageId?: string };

/** What the engine's own records say happened to one proposal. */
function settledBy(executions: ExecutionRecord[]): "succeeded" | "in_doubt" | "failed" | "none" {
  if (executions.some((e) => e.state === "SUCCEEDED")) return "succeeded";
  if (executions.some((e) => e.state === "RESERVED" || e.state === "EXTERNAL_STARTED" || e.state === "UNKNOWN_NEEDS_RECONCILE")) return "in_doubt";
  return executions.length ? "failed" : "none";
}

export function engineSendPort(user: AuthenticatedUser, journal: SendJournal | null, engine: EngineFns = ENGINE): SendPort {
  let record: JournalSend | null = null;
  // Every progress write proves this process still holds the claim; losing it mid-flight stops this attempt.
  const note = async (change: Parameters<SendJournal["update"]>[1]) => {
    if (journal && record && !(await journal.update(record.id, change))) throw new ClaimLost();
  };

  return {
    durable: journal !== null,

    async begin(plan) {
      try { return await beginOnce(plan); }
      catch (err) { if (err instanceof ClaimLost) return { draft: null, outcome: { ok: false, unknown: true, reason: "SEND_IN_PROGRESS" } }; throw err; }
    },

    async createDraft(plan) {
      try { return await draftOnce(plan); }
      catch (err) { if (err instanceof ClaimLost) return { ok: false, reason: "CLAIM_LOST" }; throw err; }
    },

    async send(plan, draft): Promise<SendOutcome> {
      // Renewed right before anything that can reach the provider: a stalled first attempt cannot race a second.
      if (journal && record && !(await journal.claim(record.id))) return { ok: false, unknown: true, reason: "SEND_IN_PROGRESS" };
      return sendOnce(plan, draft);
    },
  };

  async function beginOnce(plan: SendPlan): Promise<{ draft: { draftId: string; revision: string } | null; outcome?: SendOutcome }> {
      if (!journal) throw new Error("engineSendPort: no durable journal");
      record = await journal.begin(plan);
      // Another process (a rolling deploy, the phone and the web at once) is driving this send: never a second one.
      if (!(await journal.claim(record.id))) return { draft: null, outcome: { ok: false, unknown: true, reason: "SEND_IN_PROGRESS" } };
      if (record.sendProposalId) {
        const execs = await engine.listExecutionsForProposal(user, record.sendProposalId);
        const s = settledBy(execs);
        if (s === "succeeded") {
          const messageId = ref(execs.find((e) => e.state === "SUCCEEDED")!).messageId ?? "";
          await note({ status: "executed", ...(messageId ? { sentMessageId: messageId } : {}) });
          return { draft: null, outcome: { ok: true, messageId } };
        }
        if (s === "in_doubt") { await note({ status: "unknown", reason: "EXECUTION_OUTCOME_UNKNOWN" }); return { draft: null, outcome: { ok: false, unknown: true, reason: "EXECUTION_OUTCOME_UNKNOWN" } }; }
        // The engine's records show the send never ran (or failed before the provider): reconciled as not sent. The
        // record is closed, so the user can approve again (a new record); a stuck "unknown" never blocks for good.
        await note({ status: "failed", reason: "RECONCILED_NOT_SENT" });
        return { draft: null, outcome: { ok: false, unknown: false, reason: "RECONCILED_NOT_SENT" } };
      }
      if (record.draftProposalId) {
        const execs = await engine.listExecutionsForProposal(user, record.draftProposalId);
        const done = execs.find((e) => e.state === "SUCCEEDED");
        const r = done ? ref(done) : {};
        if (r.draftId && r.messageId) return { draft: { draftId: r.draftId, revision: r.messageId } };
      }
      return { draft: null };
  }

  async function draftOnce(plan: SendPlan): Promise<DraftOutcome> {
      const proposed = await engine.propose(user, plan.accountId, {
        action: { type: "CREATE_DRAFT", params: { threadId: plan.containerId, inReplyToMessageId: plan.anchorObjectId, to: plan.to, cc: [], subject: "", body: plan.body } },
        origin: "user",
      });
      // A draft that was not made sent nothing: the record is closed as failed (it never holds retention or a slot).
      if (!proposed.ok) { await note({ status: "failed", reason: reasonOf(proposed) }); return { ok: false, reason: reasonOf(proposed) }; }
      await note({ draftProposalId: proposed.proposal.id });
      const r = await engine.execute(user, proposed.proposal.id, { idempotencyKey: keyOf(plan, "draft"), clientBody: plan.body });
      if (r.ok) {
        const g = ref(r.execution);
        if (!g.draftId || !g.messageId) { await note({ status: "failed", reason: "DRAFT_REFERENCE_MISSING" }); return { ok: false, reason: "DRAFT_REFERENCE_MISSING" }; }
        await note({ status: "draft_created" });
        return { ok: true, draftId: g.draftId, revision: g.messageId };
      }
      // Nothing was sent whatever happened to the draft: the reply is offered again.
      const reason = r.status === "needs_reconcile" ? "DRAFT_OUTCOME_UNKNOWN" : reasonOf(r);
      await note({ status: "failed", reason });
      return { ok: false, reason };
  }

  async function sendOnce(plan: SendPlan, draft: { draftId: string; revision: string }): Promise<SendOutcome> {
      let proposalId = record?.sendProposalId ?? null;
      try {
      if (!proposalId) {
        const proposed = await engine.propose(user, plan.accountId, {
          action: { type: "SEND_EMAIL", params: { draftId: draft.draftId, threadId: plan.containerId, messageId: draft.revision } },
          origin: "user",
        });
        if (!proposed.ok) { await note({ status: "failed", reason: reasonOf(proposed) }); return { ok: false, unknown: false, reason: reasonOf(proposed) }; }
        proposalId = proposed.proposal.id;
        // Written BEFORE the engine may reach the provider: a restart from here reads the engine, never sends again.
        // A lost claim stops here: another process is driving this send.
        await note({ sendProposalId: proposalId, status: "sending" });
      }
        const c = await engine.confirm(user, proposalId, "explicit_ui");
        if (!c.ok) {
          // A refused confirmation may mean the proposal already ran: ask the engine's own records, never assume.
          const s = settledBy(await engine.listExecutionsForProposal(user, proposalId));
          if (s === "succeeded") {
            const messageId = ref((await engine.listExecutionsForProposal(user, proposalId)).find((e) => e.state === "SUCCEEDED")!).messageId ?? "";
            await note({ status: "executed", ...(messageId ? { sentMessageId: messageId } : {}) });
            return { ok: true, messageId };
          }
          if (s === "in_doubt") { await note({ status: "unknown", reason: "EXECUTION_OUTCOME_UNKNOWN" }); return { ok: false, unknown: true, reason: "EXECUTION_OUTCOME_UNKNOWN" }; }
          await note({ status: "failed", reason: "CONFIRMATION_REFUSED" });
          return { ok: false, unknown: false, reason: "CONFIRMATION_REFUSED" };
        }
        const r = await engine.execute(user, proposalId, { idempotencyKey: keyOf(plan, "send") });
        if (r.ok) {
          const messageId = ref(r.execution).messageId ?? "";
          await note({ status: "executed", ...(messageId ? { sentMessageId: messageId } : {}) });
          return { ok: true, messageId };
        }
        if (r.status === "needs_reconcile" || r.status === "duplicate_in_flight") {
          await note({ status: "unknown", reason: "EXECUTION_OUTCOME_UNKNOWN" });
          return { ok: false, unknown: true, reason: "EXECUTION_OUTCOME_UNKNOWN" };
        }
        // Refused, or failed before the provider was touched (the engine marks a post-start failure as unknown).
        await note({ status: "failed", reason: reasonOf(r) });
        return { ok: false, unknown: false, reason: reasonOf(r) };
      } catch {
        // The engine threw, or the claim was lost: whether the provider has a send cannot be known from here.
        await note({ status: "unknown", reason: "EXECUTION_OUTCOME_UNKNOWN" }).catch(() => {});
        return { ok: false, unknown: true, reason: "EXECUTION_OUTCOME_UNKNOWN" };
      }
  }
}

/** This process no longer holds the send record's claim. */
class ClaimLost extends Error { constructor() { super("vnext send claim lost"); this.name = "ClaimLost"; } }
