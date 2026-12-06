/**
 * Mobile compose + send (2026-10-08): the phone's ONE composer, end to end, through the existing engine.
 *
 *   compose = the user's natural instruction ("@Marta tell her Thursday at 3 works…") + the people they chose
 *             (+ optionally the Situation on screen) → {to, subject, body}. Recipients named by display name resolve
 *             SERVER-SIDE to the address Xaviour already holds for that person (the sender of their messages in the
 *             user's own snapshot); a typed address is taken as typed. Text comes from the existing shaper
 *             (server/compose/shapeIntent: model path with a deterministic fallback, never throws). Nothing is stored.
 *   send    = the user's final confirmation of exactly what they reviewed. The request carries the reviewed
 *             to/subject/body AND the hash the phone showed in its confirmation sheet; the server recomputes it and
 *             refuses a mismatch. Then, through the typed action engine: a real Gmail draft (COMPOSE_DRAFT for new
 *             mail; CREATE_DRAFT via saveReplyDraft for a reply, which derives the recipient from the thread) →
 *             SEND_EMAIL bound to that draft + revision, behind the engine's explicit confirmation record → receipt.
 *             Unknown provider outcome → 202 "unknown", the mark is kept, and NOTHING is retried from here.
 *   No double send: the client idempotency key replays the first answer (per process); a different payload under the
 *             same key is refused; the same content sent twice within ten minutes is refused (already_sent); the
 *             engine's own slot makes the provider call itself a no-op on replay; Gmail consumes the draft on send.
 *   Operator switch: the same one as the web composer (XAVIOUR_VNEXT_SENDS_ENABLED=true), or XAVIOUR_MOBILE_SENDS_ENABLED=true
 *   to open the phone alone. It gates the send step only; composing is harmless.
 */
import { createHash } from "node:crypto";
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountContext } from "../google/accountContext";
import { confirm, execute, propose } from "../actions/engine";
import { getDraft } from "../google/gmail";
import { saveReplyDraft } from "../actions/replyDraft";
import { threadParticipants } from "../actions/draftRecipients";
import { fetchThreadHeaders } from "../google/gmail";
import { shapeIntent } from "../compose/shapeIntent";
import * as drafts from "../pipeline/drafts";
import * as store from "../pipeline/store";
import type { Snapshot } from "../pipeline/store";
import { rawIdOf, SITUATION_ID } from "./situations";
import { MobileActionError } from "./situationActions";

export interface ComposeDeps {
  propose: typeof propose; confirm: typeof confirm; execute: typeof execute; getDraft: typeof getDraft;
  saveReplyDraft: typeof saveReplyDraft; shape: typeof shapeIntent; fetchThreadHeaders: typeof fetchThreadHeaders;
  preparedReply(ctx: GoogleAccountContext, decisionId: string, user: AuthenticatedUser): Promise<string | null>;
  sendNudge(user: AuthenticatedUser, waitingId: string): void;
  now(): number;
}
export const defaultComposeDeps = (): ComposeDeps => ({
  propose, confirm, execute, getDraft, saveReplyDraft, shape: shapeIntent, fetchThreadHeaders,
  preparedReply: async (ctx, decisionId, user) => { const d = await drafts.getOrPrepareDraft(ctx, decisionId, {}, user); return d.status === "ready" && d.body ? d.body : null; },
  sendNudge: (user, id) => { try { store.sendNudge(user, id); } catch { /* the item moved on; the mail is sent */ } },
  now: Date.now,
});

export interface MobileComposeContext {
  user: AuthenticatedUser;
  ctx: GoogleAccountContext | null;
  idKey: string;
  snapshot(): Promise<Snapshot>;
  sendsEnabled: boolean;
}

export interface RecipientIn { name?: string; address?: string }
export interface ResolvedRecipient { name: string; address: string | null }
export interface ReplyTo { threadId: string; messageId: string }
export interface ComposeRequest { instruction: string; recipients: RecipientIn[]; situationId: string | null }
export interface ComposeResult { to: ResolvedRecipient[]; subject: string; body: string; source: "model" | "structured" | "prepared"; replyTo: ReplyTo | null; situationId: string | null; contentHash: string | null }
export interface SendRequest { idempotencyKey: string; to: string[]; subject: string; body: string; confirmedHash: string; replyTo: ReplyTo | null; situationId: string | null }
export type SendResult =
  | { status: 200; result: { ok: true; status: "executed" | "already_executed"; verified: boolean }; receipt: { messageId: string; threadId: string; sentAt: string; to: string[]; subject: string; executionId: string } }
  | { status: 202; result: { ok: false; status: "unknown" }; error: "unknown_outcome"; message: string };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const KEY_RE = /^[A-Za-z0-9-]{8,128}$/, HASH_RE = /^[a-f0-9]{64}$/;
const MAX_INSTRUCTION = 4000, MAX_SUBJECT = 160, MAX_BODY = 20_000, MAX_RECIPIENTS = 6;
const TTL_MS = 10 * 60_000;
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** What the confirmation binds: recipients (lower-cased, sorted), the subject, the body. The phone shows and sends this. */
export const contentHashOf = (to: string[], subject: string, body: string): string => sha(`${[...to].map((a) => a.trim().toLowerCase()).sort().join(",")}|${subject.trim()}|${sha(body.replace(/\r\n/g, "\n").trim())}`);

export const mobileSendsEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.XAVIOUR_MOBILE_SENDS_ENABLED === "true" || env.XAVIOUR_VNEXT_SENDS_ENABLED === "true";

// MARK: request parsing

export function composeRequestOf(body: unknown): ComposeRequest | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const p = body as Record<string, unknown>;
  const instruction = typeof p.instruction === "string" ? p.instruction.replace(/\r\n/g, "\n").trim() : "";
  if (instruction.length > MAX_INSTRUCTION) return null;
  const recipients: RecipientIn[] = [];
  if (p.recipients !== undefined) {
    if (!Array.isArray(p.recipients) || p.recipients.length > MAX_RECIPIENTS) return null;
    for (const r of p.recipients) {
      if (typeof r !== "object" || r === null) return null;
      const o = r as Record<string, unknown>;
      const name = typeof o.name === "string" ? o.name.trim().slice(0, 120) : undefined;
      const address = typeof o.address === "string" ? o.address.trim().toLowerCase().slice(0, 200) : undefined;
      if (!name && !address) return null;
      if (address && !EMAIL_RE.test(address)) return null;
      recipients.push({ name, address });
    }
  }
  const situationId = typeof p.situationId === "string" && SITUATION_ID.test(p.situationId) ? p.situationId : null;
  if (!instruction && !situationId) return null; // nothing to write from
  return { instruction, recipients, situationId };
}

export function sendRequestOf(body: unknown): SendRequest | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const p = body as Record<string, unknown>;
  const idempotencyKey = typeof p.idempotencyKey === "string" && KEY_RE.test(p.idempotencyKey) ? p.idempotencyKey : null;
  const confirmedHash = typeof p.confirmedHash === "string" && HASH_RE.test(p.confirmedHash) ? p.confirmedHash : null;
  const subject = typeof p.subject === "string" ? p.subject.replace(/\s+/g, " ").trim() : "";
  const text = typeof p.body === "string" ? p.body.replace(/\r\n/g, "\n").trim() : "";
  if (!idempotencyKey || !confirmedHash || !subject || subject.length > MAX_SUBJECT || !text || text.length > MAX_BODY) return null;
  if (!Array.isArray(p.to) || !p.to.length || p.to.length > MAX_RECIPIENTS) return null;
  const to: string[] = [];
  for (const a of p.to) { if (typeof a !== "string" || !EMAIL_RE.test(a.trim())) return null; to.push(a.trim().toLowerCase()); }
  let replyTo: ReplyTo | null = null;
  if (p.replyTo !== undefined && p.replyTo !== null) {
    if (typeof p.replyTo !== "object") return null;
    const r = p.replyTo as Record<string, unknown>;
    if (typeof r.threadId !== "string" || typeof r.messageId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(r.threadId) || !/^[A-Za-z0-9_-]{1,64}$/.test(r.messageId)) return null;
    replyTo = { threadId: r.threadId, messageId: r.messageId };
  }
  const situationId = typeof p.situationId === "string" && SITUATION_ID.test(p.situationId) ? p.situationId : null;
  return { idempotencyKey, to, subject, body: text, confirmedHash, replyTo, situationId };
}

// MARK: compose

/** The people Xaviour knows by name → the address it holds for them, from this user's own snapshot only. */
export function addressBook(snap: Snapshot, self?: string): Map<string, string> {
  const book = new Map<string, string>();
  const me = self?.trim().toLowerCase();
  const put = (name: string | undefined, sender: string | undefined) => {
    const n = name?.trim().toLowerCase(), a = sender?.trim().toLowerCase();
    if (n && a && a !== me && EMAIL_RE.test(a) && !book.has(n)) book.set(n, a);
  };
  for (const d of snap.decisions) put(d.person.name, d.sourceRef.sender);
  for (const w of snap.waiting) put(w.counterpart.name, w.sourceRef.sender);
  return book;
}

/** A Situation on screen → the thread to reply in and the person it is with. Only Today decisions and Waiting items are threads. */
function threadOf(snap: Snapshot, idKey: string, situationId: string): { replyTo: ReplyTo; name: string; subject: string; decisionId?: string; waitingId?: string } | null {
  const raw = rawIdOf(snap, idKey, situationId);
  if (!raw) return null;
  if (situationId.startsWith("t:")) {
    const d = snap.decisions.find((x) => x.decisionId === raw);
    return d ? { replyTo: { threadId: d.sourceRef.providerConversationId, messageId: d.sourceRef.providerMessageId }, name: d.person.name, subject: d.headline, decisionId: d.decisionId } : null;
  }
  if (situationId.startsWith("w:")) {
    const w = snap.waiting.find((x) => x.waitingId === raw);
    return w ? { replyTo: { threadId: w.sourceRef.providerConversationId, messageId: w.sourceRef.providerMessageId }, name: w.counterpart.name, subject: w.subject, waitingId: w.waitingId } : null;
  }
  return null;
}

/** Who a reply in this thread goes to, by the engine's own rule: the anchor's sender, or (replying to yourself) the people you wrote to. */
async function replyRecipients(ctx: GoogleAccountContext, replyTo: ReplyTo, deps: ComposeDeps): Promise<string[]> {
  const headers = await deps.fetchThreadHeaders(ctx, replyTo.threadId);
  const anchor = headers.find((m) => m.id === replyTo.messageId);
  if (!anchor) return [];
  const self = ctx.account.email.toLowerCase();
  const participants = threadParticipants(headers, ctx.account.email);
  return anchor.from.email && anchor.from.email.toLowerCase() !== self ? [anchor.from.email.toLowerCase()] : anchor.to.map((a) => a.toLowerCase()).filter((a) => participants.has(a) && a !== self).slice(0, 10);
}

const REPLY_PREFIX = /^(re|aw|sv|rv|antw)\s*:/i;
const reSubject = (s: string) => (s && !REPLY_PREFIX.test(s) ? `Re: ${s}` : s);

/** Shape the email: recipients resolved server-side, text from the existing shaper (or the prepared reply for a thread). */
export async function composeMobile(c: MobileComposeContext, r: ComposeRequest, deps: ComposeDeps = defaultComposeDeps()): Promise<ComposeResult> {
  const snap = await c.snapshot();
  const book = addressBook(snap, c.ctx?.account.email);
  const thread = r.situationId ? threadOf(snap, c.idKey, r.situationId) : null;
  if (r.situationId && !thread && !r.instruction) throw new MobileActionError(404, "gone", "This has already moved on.");

  const to: ResolvedRecipient[] = r.recipients.map((x) => x.address ? { name: x.name ?? x.address, address: x.address } : { name: x.name!, address: book.get(x.name!.toLowerCase()) ?? null });
  // A reply goes to the thread's person. The address is the one the engine will derive at send time from the thread's
  // own trusted headers (the same rule as saveReplyDraft), so the review shows exactly who will receive it.
  if (!to.length && thread) {
    const derived = c.ctx ? await replyRecipients(c.ctx, thread.replyTo, deps).catch(() => []) : [];
    if (derived.length) for (const a of derived) to.push({ name: a === book.get(thread.name.toLowerCase()) ? thread.name : (to.length ? a : thread.name), address: a });
    else to.push({ name: thread.name, address: book.get(thread.name.toLowerCase()) ?? null });
  }

  let subject = "", body = "", source: ComposeResult["source"];
  const prepared = thread?.decisionId && c.ctx && !r.instruction ? await deps.preparedReply(c.ctx, thread.decisionId, c.user).catch(() => null) : null;
  if (prepared) { subject = reSubject(thread!.subject); body = prepared; source = "prepared"; }
  else {
    const intent = r.instruction || (thread ? `A short, polite follow-up on "${thread.subject}": ask for an update.` : "");
    const shaped = await deps.shape({ intent, recipientNames: to.map((x) => x.name), previous: undefined });
    subject = thread ? reSubject(thread.subject) : shaped.subject;
    body = shaped.body; source = shaped.source;
  }
  const addresses = to.map((x) => x.address).filter((a): a is string => !!a);
  return {
    to, subject: subject.slice(0, MAX_SUBJECT), body: body.slice(0, MAX_BODY), source,
    replyTo: thread?.replyTo ?? null, situationId: thread ? r.situationId : null,
    contentHash: addresses.length === to.length && to.length ? contentHashOf(addresses, subject, body) : null,
  };
}

// MARK: send

interface Remembered { at: number; fingerprint: string; outcome: Promise<SendResult> }
const replay = new Map<string, Map<string, Remembered>>();
/** Content sent (or possibly sent) in the last ten minutes, per user: the same email is never sent twice by a second tap. */
const recentlySent = new Map<string, number>();
const userKeyOf = (u: AuthenticatedUser) => `${u.tenantId}:${u.userId}`;

export function _resetMobileComposeForTests() { replay.clear(); recentlySent.clear(); }

function prune(now: number) {
  for (const [u, mine] of replay) { for (const [k, v] of mine) if (now - v.at > TTL_MS) mine.delete(k); if (!mine.size) replay.delete(u); }
  for (const [k, at] of recentlySent) if (now - at > TTL_MS) recentlySent.delete(k);
}

const reasonOf = (r: { outcome?: string; status?: string; reason?: string }) => String(r.outcome ?? r.status ?? "FAILED").toUpperCase().replace(/[^A-Z_]/g, "_").slice(0, 40);

/** POST /api/v1/mobile/compose/send: final confirmation → draft → SEND_EMAIL → receipt. Never retries a provider call. */
export async function sendMobile(c: MobileComposeContext, r: SendRequest, deps: ComposeDeps = defaultComposeDeps()): Promise<SendResult> {
  const hash = contentHashOf(r.to, r.subject, r.body);
  if (hash !== r.confirmedHash) throw new MobileActionError(409, "stale_content", "What you confirmed is not what is about to be sent. Review it again.");
  if (!c.sendsEnabled) throw new MobileActionError(409, "sends_disabled", "Sending is switched off right now.");
  const now = deps.now();
  prune(now);
  const userKey = userKeyOf(c.user);
  const fingerprint = hash;
  const seen = replay.get(userKey)?.get(r.idempotencyKey);
  if (seen) {
    if (seen.fingerprint !== fingerprint) throw new MobileActionError(409, "key_reused", "That request id was already used for a different email.");
    return seen.outcome;
  }
  const sentMark = `${userKey}|${hash}`;
  if (recentlySent.has(sentMark)) throw new MobileActionError(409, "already_sent", "This email went out a moment ago. Check Sent before sending it again.");
  recentlySent.set(sentMark, now); // reserved BEFORE the engine call: two quick taps cannot both pass
  const outcome = performSend(c, r, deps).catch((err) => { recentlySent.delete(sentMark); replay.get(userKey)?.delete(r.idempotencyKey); throw err; });
  const mine = replay.get(userKey) ?? new Map<string, Remembered>();
  mine.set(r.idempotencyKey, { at: now, fingerprint, outcome });
  replay.set(userKey, mine);
  return outcome;
}

async function performSend(c: MobileComposeContext, r: SendRequest, deps: ComposeDeps): Promise<SendResult> {
  if (!c.ctx) throw new MobileActionError(409, "reconnect_required", "Reconnect your Google account first.");
  const ctx = c.ctx;
  // 1. The real Gmail draft, through the engine (its own idempotency slot and body-hash check apply).
  let draftId: string, threadId: string;
  if (r.replyTo) {
    const saved = await deps.saveReplyDraft(c.user, ctx, { threadId: r.replyTo.threadId, inReplyToMessageId: r.replyTo.messageId, subject: r.subject, body: r.body }, `mobile:compose:${r.idempotencyKey}`);
    if (!saved.ok) {
      if (saved.status === 202) return unknown("Xaviour could not confirm the draft yet. Check Gmail before trying again.");
      throw new MobileActionError(saved.status, "draft_failed", saved.reason ?? saved.error);
    }
    // The thread decides the recipient (server-derived); the user confirmed the same person by name and address.
    if (!saved.to.some((a) => r.to.includes(a.toLowerCase()))) throw new MobileActionError(409, "recipient_mismatch", "The thread's recipient is not the person you confirmed.");
    draftId = saved.draftId; threadId = saved.threadId;
  } else {
    const proposed = await deps.propose(c.user, ctx.account.id, { action: { type: "COMPOSE_DRAFT", params: { to: r.to, cc: [], subject: r.subject, body: r.body } }, origin: "user" });
    if (!proposed.ok) throw new MobileActionError(409, "refused", proposed.reason ?? reasonOf(proposed));
    const ex = await deps.execute(c.user, proposed.proposal.id, { idempotencyKey: `mobile:compose:${r.idempotencyKey}`, clientBody: r.body });
    if (!ex.ok) {
      if (ex.status === "needs_reconcile") return unknown("Xaviour could not confirm the draft yet. Check Gmail before trying again.");
      throw new MobileActionError(409, "refused", ex.reason ?? reasonOf(ex));
    }
    const g = (ex.execution.googleResourceRef ?? {}) as { draftId?: string; threadId?: string };
    if (!g.draftId) throw new MobileActionError(502, "refused", "Gmail did not return the draft.");
    draftId = g.draftId; threadId = g.threadId ?? "";
  }
  // 2. The exact revision Gmail holds for that draft: SEND_EMAIL is bound to it (the adapter refuses any other).
  const draft = await deps.getDraft(ctx, draftId);
  if (!draft) throw new MobileActionError(409, "refused", "The draft is no longer there.");
  if (!draft.to.some((a) => r.to.includes(a.toLowerCase()))) throw new MobileActionError(409, "recipient_mismatch", "The draft's recipient is not the one you confirmed.");
  // 3. SEND_EMAIL behind the engine's explicit confirmation record: this request IS the user's final confirmation.
  const proposed = await deps.propose(c.user, ctx.account.id, { action: { type: "SEND_EMAIL", params: { draftId, threadId: draft.threadId || threadId, messageId: draft.messageId } }, origin: "user" });
  if (!proposed.ok) throw new MobileActionError(409, "refused", proposed.reason ?? reasonOf(proposed));
  const confirmed = await deps.confirm(c.user, proposed.proposal.id, "explicit_ui");
  if (!confirmed.ok) throw new MobileActionError(409, "refused", confirmed.reason ?? "Confirmation refused.");
  const ex = await deps.execute(c.user, proposed.proposal.id, { idempotencyKey: `mobile:send:${draftId}` });
  if (ex.ok) {
    const ref = (ex.execution.googleResourceRef ?? {}) as { messageId?: string; threadId?: string };
    const gone = (await deps.getDraft(ctx, draftId).catch(() => undefined)) === null;
    if (r.situationId?.startsWith("w:")) { const raw = rawIdOf(await c.snapshot(), c.idKey, r.situationId); if (raw) deps.sendNudge(c.user, raw); }
    return { status: 200, result: { ok: true, status: ex.status === "already_executed" ? "already_executed" : "executed", verified: Boolean(ref.messageId) && gone },
      receipt: { messageId: ref.messageId ?? "", threadId: ref.threadId ?? draft.threadId, sentAt: ex.execution.completedAt ?? new Date(deps.now()).toISOString(), to: r.to, subject: r.subject, executionId: ex.execution.id } };
  }
  // Unknown outcome: the call may have reached Gmail. Nothing is retried from here; the user checks Sent first.
  if (ex.status === "needs_reconcile" || ex.status === "duplicate_in_flight") return unknown("Gmail did not confirm. Xaviour will not send this again by itself. Check Sent first.");
  throw new MobileActionError(409, "refused", ex.reason ?? reasonOf(ex));
}

const unknown = (message: string): SendResult => ({ status: 202, result: { ok: false, status: "unknown" }, error: "unknown_outcome", message });
