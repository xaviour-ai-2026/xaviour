/**
 * vNext composer: sending a NEW email (not a reply to a Situation) through the EXISTING action engine, in two
 * server-side steps the canvas drives, with a human confirmation between them:
 *   prepare = COMPOSE_DRAFT through the engine (origin "user", humanOnly policy): a real Gmail draft is created from
 *             the reviewed subject/body; the response names the draft, its Gmail revision (the draft message id, which
 *             Gmail rotates on every edit) and a content hash over recipients + subject + body.
 *   send    = SEND_EMAIL bound to that draft AND that revision, behind the engine's explicit confirmation record.
 *             The content hash the user confirmed is recomputed from the engine's own COMPOSE_DRAFT record (recipients,
 *             subject, body sha256) and must match; the revision must be the one that draft execution produced.
 *             So a confirmation of one review can never send different content, and an edited draft is refused by the
 *             engine's own revision check at the provider.
 * Recipients: a card's opaque party reference resolves through THIS user's own party graph to the real address; an
 * explicit address is taken as typed. Nothing about the account comes from the client (the vault names it).
 * No second send: vNext API calls are serialized per user, Gmail consumes the draft on send (a retry finds no draft and
 * is refused before anything leaves), and the engine's idempotency slot makes a replay of the same execution a no-op.
 * The operator switch XAVIOUR_VNEXT_SENDS_ENABLED gates the send step only; preparing a draft is harmless.
 */
import { createHash } from "node:crypto";
import { confirm, execute, propose } from "../actions/engine";
import { getProposal, listExecutionsForProposal } from "../actions/repository";
import { getDraft } from "../google/gmail";
import { resolveDefaultAccountContext } from "../google/accountContext";
import type { GoogleAccountContext } from "../google/accountContext";
import type { AuthenticatedUser } from "../identity";
import { partyRef, type RecipientRef } from "../../../../vnext/src/api/compose.ts";
import type { UserSystem } from "./data";

export interface ComposeSendDeps {
  propose: typeof propose; confirm: typeof confirm; execute: typeof execute;
  getProposal: typeof getProposal; listExecutionsForProposal: typeof listExecutionsForProposal;
  getDraft: typeof getDraft;
  accountContext(user: AuthenticatedUser): Promise<GoogleAccountContext | null>;
  now(): number;
}
export const defaultComposeSendDeps = (): ComposeSendDeps => ({ propose, confirm, execute, getProposal, listExecutionsForProposal, getDraft, accountContext: resolveDefaultAccountContext, now: Date.now });

export interface ApiResult { status: number; body: unknown }
export interface ResolvedRecipient { name: string; address: string | null }
export interface PrepareRequest { recipients: RecipientRef[]; subject: string; body: string }
export interface SendRequest { draftProposalId: string; draftId: string; revision: string; contentHash: string }

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, ID_RE = /^[A-Za-z0-9_-]{1,64}$/, HASH_RE = /^[a-f0-9]{64}$/;
const MAX_SUBJECT = 120, MAX_BODY = 2000;
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const json = (status: number, body: unknown): ApiResult => ({ status, body });

/** What the confirmation is bound to: the recipients, the subject and the body, as the engine recorded them. */
export const contentHashOf = (to: string[], subject: string, bodySha256: string): string => sha(`${[...to].map((a) => a.toLowerCase()).sort().join(",")}|${subject}|${bodySha256}`);

/** Resolves the client's recipient list through the user's own party graph. Unknown reference → refused (null). */
export function resolveRecipients(user: AuthenticatedUser, loaded: UserSystem, recipients: RecipientRef[]): ResolvedRecipient[] | null {
  const out: ResolvedRecipient[] = [];
  for (const rec of recipients) {
    if ("address" in rec) { out.push({ name: rec.address, address: rec.address }); continue; }
    const party = [...loaded.sys.graph.parties.values()].find((p) => partyRef(user.tenantId, p.id) === rec.ref);
    if (!party) return null;
    out.push({ name: party.display, address: loaded.sys.graph.identityOf(party.id) ?? null });
  }
  return out;
}

/** The prepare body, bounded: up to six recipients (refs or addresses), a subject and a plain-text body. */
export function prepareRequestOf(body: unknown): PrepareRequest | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const p = body as Record<string, unknown>;
  if (!Array.isArray(p.recipients) || !p.recipients.length || p.recipients.length > 6) return null;
  const recipients: RecipientRef[] = [];
  for (const r of p.recipients) {
    if (typeof r !== "object" || r === null) return null;
    const o = r as Record<string, unknown>;
    if (typeof o.ref === "string" && /^[a-f0-9]{16}$/.test(o.ref)) recipients.push({ ref: o.ref });
    else if (typeof o.address === "string" && o.address.length <= 200 && EMAIL_RE.test(o.address.trim())) recipients.push({ address: o.address.trim().toLowerCase() });
    else return null;
  }
  const subject = typeof p.subject === "string" ? p.subject.replace(/\s+/g, " ").trim() : "";
  const text = typeof p.body === "string" ? p.body.replace(/\r\n/g, "\n").trim() : "";
  if (!subject || subject.length > MAX_SUBJECT || !text || text.length > MAX_BODY) return null;
  return { recipients, subject, body: text };
}

/** The send body: the draft proposal, the draft, the exact revision reviewed and the content hash confirmed. */
export function sendRequestOf(body: unknown): SendRequest | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const p = body as Record<string, unknown>;
  const s = (k: string, re: RegExp) => (typeof p[k] === "string" && re.test(p[k] as string) ? (p[k] as string) : null);
  const draftProposalId = s("draftProposalId", /^[A-Za-z0-9_-]{1,80}$/), draftId = s("draftId", ID_RE), revision = s("revision", ID_RE), contentHash = s("contentHash", HASH_RE);
  return draftProposalId && draftId && revision && contentHash ? { draftProposalId, draftId, revision, contentHash } : null;
}

/**
 * The composer's own guard on what the user reviewed (the Situation Guardian binds to a Situation; a new email has
 * none): plain text only, no markup, no control characters, every recipient a real address. Codes, not prose.
 */
export function composeGuard(to: ResolvedRecipient[], subject: string, body: string): string[] {
  const codes: string[] = [];
  if (to.some((r) => !r.address || !EMAIL_RE.test(r.address))) codes.push("RECIPIENT_ADDRESS_UNKNOWN");
  if (/<[a-z!/]/i.test(`${subject}\n${body}`)) codes.push("MARKUP");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(`${subject}${body}`)) codes.push("CONTROL_CHARACTERS");
  if (/\r|\n/.test(subject)) codes.push("SUBJECT_LINE_BREAK");
  return codes;
}

const reasonOf = (r: { outcome?: string; status?: string; reason?: string }) => ({ code: String(r.outcome ?? r.status ?? "FAILED").toUpperCase().replace(/[^A-Z_]/g, "_").slice(0, 40), reason: r.reason ?? "" });

/** POST /api/vnext/compose/prepare: the reviewed email becomes a real Gmail draft; the review binding is returned. */
export async function prepareSend(user: AuthenticatedUser, loaded: UserSystem, r: PrepareRequest, enabled: boolean, deps: ComposeSendDeps = defaultComposeSendDeps()): Promise<ApiResult> {
  const resolved = resolveRecipients(user, loaded, r.recipients);
  if (!resolved) return json(400, { error: "invalid_request", reasons: ["RECIPIENT"] });
  const codes = composeGuard(resolved, r.subject, r.body);
  if (codes.length) return json(409, { error: "refused", reasons: codes });
  const ctx = await deps.accountContext(user);
  if (!ctx) return json(409, { error: "Not connected", reconnectRequired: true });
  const to = resolved.map((x) => x.address!);
  const proposed = await deps.propose(user, ctx.account.id, { action: { type: "COMPOSE_DRAFT", params: { to, cc: [], subject: r.subject, body: r.body } }, origin: "user" });
  if (!proposed.ok) return json(409, { error: "refused", reasons: [reasonOf(proposed).code], detail: proposed.reason });
  const bodySha256 = (proposed.proposal.evidence.find((e) => typeof (e as { bodySha256?: unknown })?.bodySha256 === "string") as { bodySha256: string } | undefined)?.bodySha256 ?? sha(r.body);
  // The draft body is re-supplied for multi-task safety; the engine only accepts it when it hashes to what it recorded.
  const ex = await deps.execute(user, proposed.proposal.id, { idempotencyKey: "vnext:compose:draft", clientBody: r.body });
  if (!ex.ok) return json(ex.status === "needs_reconcile" ? 202 : 409, { error: "refused", reasons: [reasonOf(ex).code], detail: ex.reason });
  const g = (ex.execution.googleResourceRef ?? {}) as { draftId?: string; messageId?: string; threadId?: string };
  if (!g.draftId || !g.messageId) return json(502, { error: "refused", reasons: ["DRAFT_REFERENCE_MISSING"] });
  return json(200, {
    review: { draftProposalId: proposed.proposal.id, draftId: g.draftId, revision: g.messageId, threadId: g.threadId ?? "", to: resolved, subject: r.subject, body: r.body, contentHash: contentHashOf(to, r.subject, bodySha256) },
    sendsEnabled: enabled,
  });
}

// Release 102 (review): a reply sent from the Brief page is remembered per user and per message it answered, until the
// sent copy is read back from Gmail and the card moves on, so a reload cannot offer (and send) a second reply to it.
const gr = globalThis as typeof globalThis & { __xaviourReplied?: Map<string, number> };
const REPLIED = (gr.__xaviourReplied ??= new Map());
const REPLIED_TTL = 24 * 3_600_000;
const repliedKey = (user: AuthenticatedUser, messageId: string) => `${user.tenantId}|${user.userId}|${messageId}`;
/** Did this user already send a reply to that message from Xaviour (this process, last 24 hours)? */
export function repliedFromXaviour(user: AuthenticatedUser, messageId: string, now = Date.now()): boolean {
  const at = REPLIED.get(repliedKey(user, messageId));
  return at !== undefined && now - at < REPLIED_TTL;
}

/**
 * POST /api/vnext/compose/send: the user's final confirmation of exactly that review. Refused before any provider call
 * when sends are off, the review is not this user's own executed COMPOSE_DRAFT, the content hash differs, or the
 * revision is not the one that draft produced. Then: propose SEND_EMAIL → explicit confirmation → execute → receipt.
 */
export async function confirmSend(user: AuthenticatedUser, r: SendRequest, enabled: boolean, deps: ComposeSendDeps = defaultComposeSendDeps(), replies = false): Promise<ApiResult> {
  if (!enabled) return json(409, { error: "refused", reasons: ["SENDS_DISABLED"] });
  const proposal = await deps.getProposal(user, r.draftProposalId);
  // A reply draft (release 102) sends only where reply sends are on for this user (http.ts replySendsEnabled + the Brief page).
  if (proposal?.actionType === "CREATE_DRAFT" && !replies) return json(409, { error: "refused", reasons: ["SENDS_DISABLED"] });
  // Release 102: a reply draft the Brief page saved (CREATE_DRAFT, origin user: briefActions.replyDraft) is sent the
  // same way as a new email's draft: the same content-hash and revision checks, the same explicit confirmation.
  if (!proposal || !["COMPOSE_DRAFT", "CREATE_DRAFT"].includes(proposal.actionType) || proposal.origin !== "user") return json(404, { error: "not_found", reasons: ["REVIEW"] });
  const p = proposal.params as { to?: unknown; subject?: unknown };
  const bodySha256 = (proposal.evidence.find((e) => typeof (e as { bodySha256?: unknown })?.bodySha256 === "string") as { bodySha256: string } | undefined)?.bodySha256;
  if (!Array.isArray(p.to) || typeof p.subject !== "string" || !bodySha256) return json(409, { error: "refused", reasons: ["REVIEW_INCOMPLETE"] });
  if (contentHashOf(p.to as string[], p.subject, bodySha256) !== r.contentHash) return json(409, { error: "refused", reasons: ["STALE_CONTENT"] });
  const made = (await deps.listExecutionsForProposal(user, r.draftProposalId)).find((e) => e.state === "SUCCEEDED");
  const g = (made?.googleResourceRef ?? {}) as { draftId?: string; messageId?: string; threadId?: string };
  if (!made || g.draftId !== r.draftId || g.messageId !== r.revision) return json(409, { error: "refused", reasons: ["STALE_REVISION"] });
  const ctx = await deps.accountContext(user);
  if (!ctx || ctx.account.id !== proposal.googleAccountId) return json(409, { error: "Not connected", reconnectRequired: true });

  const proposed = await deps.propose(user, ctx.account.id, { action: { type: "SEND_EMAIL", params: { draftId: r.draftId, threadId: g.threadId ?? "", messageId: r.revision } }, origin: "user" });
  if (!proposed.ok) return json(409, { error: "refused", reasons: [reasonOf(proposed).code], detail: proposed.reason });
  // The explicit confirmation record the engine consumes: this request IS the user's final confirmation.
  const c = await deps.confirm(user, proposed.proposal.id, "explicit_ui");
  if (!c.ok) return json(409, { error: "refused", reasons: ["CONFIRMATION_REFUSED"], detail: c.reason });
  const ex = await deps.execute(user, proposed.proposal.id, { idempotencyKey: `vnext:send:${r.draftId}` });
  if (ex.ok) {
    const answered = (proposal.params as { inReplyToMessageId?: unknown }).inReplyToMessageId;
    if (proposal.actionType === "CREATE_DRAFT" && typeof answered === "string") REPLIED.set(repliedKey(user, answered), deps.now());
    const ref = (ex.execution.googleResourceRef ?? {}) as { messageId?: string; threadId?: string };
    // Provider verification: Gmail returned the sent message id and no longer holds the draft (it was consumed).
    const draftGone = (await deps.getDraft(ctx, r.draftId).catch(() => undefined)) === null;
    const sentAt = ex.execution.completedAt ?? new Date(deps.now()).toISOString();
    return json(200, { result: { ok: true, status: ex.status === "already_executed" ? "already_executed" : "executed", verified: Boolean(ref.messageId) && draftGone },
      receipt: { messageId: ref.messageId ?? "", threadId: ref.threadId ?? g.threadId ?? "", sentAt, to: p.to, subject: p.subject, executionId: ex.execution.id, approvedBy: user.userId, summary: "Email sent. Confirmed by you. Accepted by Gmail." } });
  }
  // Unknown outcome: the call may have reached Gmail. Nothing is retried from here; the user checks Sent first.
  if (ex.status === "needs_reconcile" || ex.status === "duplicate_in_flight") return json(202, { result: { ok: false, status: "unknown" }, error: "unknown_outcome", reasons: ["EXECUTION_OUTCOME_UNKNOWN"], detail: ex.reason });
  const why = reasonOf(ex);
  return json(409, { error: "refused", reasons: [why.code], detail: ex.reason });
}
