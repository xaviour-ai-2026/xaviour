/**
 * Human recovery of a send whose outcome is unknown (the engine started the send and never learned whether the
 * provider accepted it, or the process died in between). Only the user can tell, by checking their Sent folder:
 *   checked_sent      "I checked Sent: it was sent"      -> the attempt is executed; it is never sent again
 *   checked_not_sent  "I checked Sent: it was not sent"  -> the attempt is settled as failed; the old proposal is
 *                                                           withdrawn, so a NEW proposal (and a new confirmation) is
 *                                                           needed before anything can be sent
 * This module is the in-memory half: the ledger, the proposal and the Situation. The durable half (the write-ahead
 * record and the engine's own execution record) is settled FIRST by the application's RecoveryPort, so memory never
 * claims what the database does not hold. The card offers these two actions only while it is on hold for an unknown
 * send (clientProjection.actionsFor); the API refuses them otherwise.
 */
import { decisionTurn, recordUserEvent, setState, type DecisionResult } from "./decisionApi.ts";
import { processPending, runTurn } from "./orchestrator.ts";
import type { Sys } from "./system.ts";
import type { SendRecord, Session } from "./types.ts";

export type SentAnswer = "checked_sent" | "checked_not_sent";
export const SENT_ANSWERS: readonly SentAnswer[] = ["checked_sent", "checked_not_sent"];

/** The unresolved sends this Situation is on hold for: by conversation or by the ask they were for (as holdOf). */
export function unresolvedSendsOf(sys: Sys, situationId: string): SendRecord[] {
  const events = sys.correlator.eventsOf(situationId);
  const itemIds = new Set(events.flatMap((e) => sys.items.get(e.id)?.items ?? []).map((i) => i.id));
  return sys.sends.filter((s) => s.status === "unknown" && (s.targetIds.some((t) => itemIds.has(t)) || events.some((e) => e.providerRef.accountId === s.accountId && e.providerRef.containerId === s.containerId)));
}

/** What the durable half settled, per ledger entry: executed (sent, on the user's word or the engine's record) or failed. */
export interface SendOutcome { id: string; as: "executed" | "failed" }

/**
 * Apply the settled outcomes to the ledger, the proposals and the Situation, then let the orchestrator place it.
 * Only entries this Situation is on hold for are touched; an entry already settled is left alone.
 */
export function applySendOutcomes(sys: Sys, session: Session, situationId: string, outcomes: SendOutcome[]): DecisionResult {
  const sit = sys.store.get(situationId);
  const open = unresolvedSendsOf(sys, situationId);
  const mine = outcomes.flatMap((o) => { const s = open.find((x) => x.id === o.id); return s ? [{ s, as: o.as }] : []; });
  if (!mine.length) return { ok: false, error: "refused", reasons: ["NOTHING_UNRESOLVED"] };
  for (const { s, as } of mine) {
    const decision = sys.decisions.find((d) => d.id === s.decisionId);
    const proposal = decision ? sys.proposals.get(decision.proposalId, decision.proposalVersion) : undefined;
    if (as === "executed") {
      // Executed on the user's word (or the engine's own record): the provider's echo links on the next pull. Never sent again.
      s.status = "executed"; s.verified = true;
      if (proposal) { proposal.status = "executed"; proposal.verified = true; }
      sys.receipts.push({ id: sys.ids.next("rcpt"), situationId, proposalId: proposal?.id ?? s.decisionId, proposalVersion: proposal?.version ?? 0, action: "SEND_EMAIL", approvedBy: session.userId, approvedAt: sys.clock.now(), verified: true, summary: "Reply confirmed as sent, after the Sent folder was checked.", undo: "A sent message cannot be recalled." });
    } else {
      // Not sent: the attempt is closed. The old proposal cannot be approved again; a fresh one is prepared on open.
      s.status = "failed"; s.verified = false;
      if (proposal) proposal.status = "withdrawn";
      sys.store.bumpContext(situationId); // the picture changed: a new reply must be prepared against the new context
    }
  }
  const allSent = mine.every((m) => m.as === "executed");
  const answer: SentAnswer = allSent ? "checked_sent" : "checked_not_sent";
  recordUserEvent(sys, "user.decision", situationId, { kind: answer, sends: mine.length });
  setState(sys, situationId, (x) => { x.hold = undefined; x.state = allSent ? "verifying" : "needs_user"; x.stateCause = allSent ? "USER_CHECKED_SENT" : "USER_CHECKED_NOT_SENT"; });
  decisionTurn(sys, sit, `decision:${answer}`, sit.state, [allSent ? "EXECUTED_ON_USER_WORD" : "ATTEMPT_CLOSED_BY_USER"]);
  processPending(sys);
  runTurn(sys, situationId, `decision:${answer}:settle`, { prepare: !allSent });
  return { ok: true, status: allSent ? "confirmed_sent" : "confirmed_not_sent", detail: { sends: mine.length } };
}
