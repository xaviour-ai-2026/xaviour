/**
 * Sending a prepared reply through a REAL action engine (apps/web server/actions/engine.ts), asynchronously:
 *   card (offered review + exact proposal) -> authorizeApproval (version/context/hash binding, Guardian, server-derived
 *   human decision) -> write-ahead record -> draft -> send (explicit confirmation inside the engine) -> outcome
 *   -> the Situation, as every client then reads it.
 * vNext never talks to Gmail here: the port does, and only through the engine (its own recipient protection, revision
 * binding, idempotency and UNKNOWN_NEEDS_RECONCILE). Nothing about recipients, content, thread or account comes from the
 * client: the plan is built from the server's proposal and event log. Sending is refused unless the port keeps a DURABLE
 * write-ahead record, so a restart can only ever resume a send, never start a second one.
 */
import { projectSituation } from "../clientProjection.ts";
import { authorizeApproval, decisionTurn, failSend, openLedger, recordUserEvent, setState } from "../decisionApi.ts";
import { processPending, runTurn } from "../orchestrator.ts";
import type { Sys } from "../system.ts";
import type { DecisionRecord, Proposal, Session } from "../types.ts";
import type { ApiResponse } from "./handler.ts";

/** What the engine needs, all server-side: never shown to a client. */
export interface SendPlan {
  decisionId: string; situationId: string; accountId: string;
  containerId: string; anchorObjectId: string; anchorEventId: string;
  to: string[]; body: string; contentHash: string; contextVersion: number;
}
export type DraftOutcome = { ok: true; draftId: string; revision: string } | { ok: false; reason: string };
export type SendOutcome = { ok: true; messageId: string } | { ok: false; unknown: boolean; reason: string };
export interface SendPort {
  /** False until the write-ahead record is durable (the proposed 0017 vnext_send_decisions): then nothing is sent. */
  readonly durable: boolean;
  /** Set when the operator has sends switched off (the reason code the refusal carries): nothing is sent, nothing is recorded. */
  readonly disabled?: string;
  /**
   * Write-ahead, before any provider call. Returns what an earlier attempt of this same send already did, read from the
   * engine's own execution records: the draft it made, or the send's outcome (then nothing is attempted again).
   */
  begin(plan: SendPlan): Promise<{ draft: { draftId: string; revision: string } | null; outcome?: SendOutcome }>;
  createDraft(plan: SendPlan): Promise<DraftOutcome>;
  send(plan: SendPlan, draft: { draftId: string; revision: string }): Promise<SendOutcome>;
}

const APPROVE_FIELDS = ["action", "version", "proposalId", "proposalVersion", "contextVersion", "contentHash"];
const json = (status: number, body: unknown): ApiResponse => ({ status, body });
const STATUS: Record<string, number> = { invalid_decision: 400, not_found: 404, refused: 409, unauthenticated: 401 };

/** POST .../decision {action:"approve", ...} for one Situation, through the port. Every refusal happens before a provider call. */
export async function approveThroughPort(sys: Sys, session: Session, situationId: string, body: unknown, port: SendPort): Promise<ApiResponse> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return json(400, { error: "invalid_decision", reasons: ["NOT_AN_OBJECT"] });
  const p = body as Record<string, unknown>;
  const extra = Object.keys(p).filter((k) => !APPROVE_FIELDS.includes(k));
  if (extra.length) return json(400, { error: "invalid_decision", reasons: extra.map((k) => `UNKNOWN_FIELD:${k}`) });
  if (!Number.isInteger(p.version)) return json(400, { error: "invalid_decision", reasons: ["VERSION"] });
  const card = projectSituation(sys, session, situationId);
  if (!card) return json(404, { error: "not_found", reasons: ["SITUATION"] });
  if (p.version !== card.version) return json(409, { error: "refused", reasons: ["STALE_VERSION"], currentVersion: card.version });
  // Only what the card offered: a prepared reply under review. A client cannot invent a send.
  if (!card.preparedAction || ![card.primaryAction, ...card.secondaryActions].some((a) => a?.action === "review")) return json(409, { error: "refused", reasons: ["NOT_OFFERED"], currentVersion: card.version });
  if (port.disabled) return json(409, { error: "refused", reasons: [port.disabled], currentVersion: card.version });
  if (!port.durable) return json(409, { error: "refused", reasons: ["SEND_NOT_DURABLE"], currentVersion: card.version });

  const a = authorizeApproval(sys, session, { kind: "approve", situationId, proposalId: p.proposalId, proposalVersion: p.proposalVersion, contextVersion: p.contextVersion, contentHash: p.contentHash });
  if (!("decision" in a)) return json(a.ok ? 409 : STATUS[a.error] ?? 409, { ...a, currentVersion: sys.store.get(situationId).version });
  const { proposal, decision } = a;
  const sit = sys.store.get(situationId);
  const draftText = sys.drafts.get(proposal);
  if (draftText === null) return done(sys, session, situationId, failSend(sys, sit, proposal, undefined, "CONTENT_UNAVAILABLE", false));
  const anchor = sys.log.get(proposal.anchorEventId);
  const plan: SendPlan = {
    decisionId: decision.id, situationId, accountId: proposal.action.accountId, containerId: proposal.action.containerId,
    anchorObjectId: anchor.providerRef.objectId, anchorEventId: anchor.id, to: [...proposal.action.to], body: draftText,
    contentHash: proposal.contentHash, contextVersion: decision.contextVersion,
  };

  const prior = await port.begin(plan);
  if (prior.outcome) {
    // An earlier attempt got as far as the send: its recorded outcome stands. Never a second send.
    const ledger = openLedger(sys, proposal, decision);
    const o = prior.outcome;
    return done(sys, session, situationId, o.ok ? settleSent(sys, session, situationId, proposal, decision, o.messageId) : failSend(sys, sit, proposal, ledger, o.reason, o.unknown));
  }
  let draft = prior.draft;
  if (!draft) {
    const d = await port.createDraft(plan);
    // A draft that was not made sent nothing: the reply is offered again (the engine said why, e.g. a recipient).
    if (!d.ok) return done(sys, session, situationId, failSend(sys, sit, proposal, undefined, d.reason, false));
    draft = { draftId: d.draftId, revision: d.revision };
  }
  const ledger = openLedger(sys, proposal, decision);
  const s = await port.send(plan, draft);
  if (!s.ok) return done(sys, session, situationId, failSend(sys, sit, proposal, ledger, s.reason, s.unknown));
  return done(sys, session, situationId, settleSent(sys, session, situationId, proposal, decision, s.messageId));
}

/**
 * The engine confirmed the send (the provider returned the sent message's id): the ledger settles the asks the reply
 * was for, a receipt is kept, and the Situation leaves "acting". Its own echo arriving through the next pull links to it.
 */
function settleSent(sys: Sys, session: Session, situationId: string, proposal: Proposal, decision: DecisionRecord, messageId: string) {
  // Already settled (a resumed approval of a send this system already recorded): one receipt per send, never two.
  if (proposal.verified) return { ok: true as const, status: "already_executed" };
  const ledger = openLedger(sys, proposal, decision);
  ledger.status = "executed"; ledger.messageId = messageId; ledger.verified = true;
  proposal.status = "executed"; proposal.verified = true;
  const sit = setState(sys, situationId, (s) => { s.state = "verifying"; s.stateCause = "EXECUTED"; s.hold = undefined; });
  const receipt = { id: sys.ids.next("rcpt"), situationId, proposalId: proposal.id, proposalVersion: proposal.version, action: proposal.action.type, approvedBy: session.userId, approvedAt: decision.at, verified: true, summary: "Reply sent in the conversation. Approved by the user. Confirmed by the provider.", undo: "A sent message cannot be recalled." };
  sys.receipts.push(receipt);
  recordUserEvent(sys, "user.decision", situationId, { kind: "approve", proposalVersion: proposal.version, edited: proposal.origin === "edited_by_user" });
  decisionTurn(sys, sit, "decision:approve:executed", "acting", ["HUMAN_ORIGIN_DERIVED_BY_SERVER", "EXECUTED_ONCE", "PROVIDER_CONFIRMED", `RECEIPT:${receipt.id}`]);
  processPending(sys);
  if (sys.store.get(situationId).state === "verifying") runTurn(sys, situationId, "decision:approve:settle");
  return { ok: true as const, status: "executed", detail: { receiptId: receipt.id } };
}

function done(sys: Sys, session: Session, situationId: string, r: { ok: boolean; status?: string; error?: string; reasons?: string[] }): ApiResponse {
  const situation = projectSituation(sys, session, situationId);
  return r.ok ? json(200, { result: r, situation }) : json(STATUS[r.error ?? "refused"] ?? 409, { ...r, currentVersion: situation?.version });
}
