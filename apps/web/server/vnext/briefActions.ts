/**
 * Brief page actions beyond decisions (owner's asks, 16 Nov 2026, round 3). Pilot owner only (the routes gate it).
 *   senderNames   human names for the cards on screen: the From header's display name, read on demand (headers only,
 *                 format=metadata) and kept in memory only; a cleaned domain when there is none ("Ryanair").
 *   replyDraft    the engine's prepared reply, as the owner edited it, saved as a Gmail DRAFT in its own thread through
 *                 the existing CREATE_DRAFT action (origin user; recipients from the proposal, never from the page).
 *                 Nothing is sent: there is no send step here.
 *   archiveSender after an unsubscribe: the inbox mail from that sender is archived under the label
 *                 "Xaviour/Unsubscribed" (remove INBOX, add the label; nothing deleted); `undo` puts it back. Each message's
 *                 From domain is re-checked from its headers before it moves, so a loose Gmail search never widens it.
 */
import { createHash } from "node:crypto";
import { execute, propose } from "../actions/engine";
import { contextFor, getBroker, type GoogleAccountContext } from "../google/accountContext";
import { batchModifyLabels, ensureLabel, fetchMetadataBatch, findLabelId, listMessageIds } from "../google/gmail";
import type { AuthenticatedUser } from "../identity";
import { getVault } from "../vault";
import { composeGuard, contentHashOf, repliedFromXaviour } from "./composeSend";
import type { Sys } from "../../../../vnext/src/system.ts";
import { replyTarget } from "./briefStory";

export interface ApiResult { status: number; body: unknown }
const json = (status: number, body: unknown): ApiResult => ({ status, body });

/* ── Names ── */
const GENERIC = /^(no-?reply|do-?not-?reply|notifications?|info|news(letter)?|team|support|hello|mail(er)?|service|updates?|alerts?|billing|accounts?)$/i;
const SUFFIX = /(e?mail|news|notify|notifications|info|marketing|comms)$/i;
const SLDS = new Set(["co", "com", "org", "net", "gov", "ac", "edu"]);
/** A readable name from an address alone: "no-reply@service.ryanairemail.com" → "Ryanair". Pure, for tests. */
export function domainName(address: string): string {
  const host = (address.split("@")[1] ?? address).toLowerCase().replace(/\.$/, "");
  const labels = host.split(".").filter(Boolean);
  if (labels.length < 2) return host;
  // The registrable name: the label before the public suffix (".ie", ".com", ".co.uk").
  const tld = labels.length >= 3 && SLDS.has(labels.at(-2)!) ? 2 : 1;
  let core = labels.at(-1 - tld) ?? labels[0]!;
  if (core.length > 6 && SUFFIX.test(core)) core = core.replace(SUFFIX, "");
  core = core.replace(/[-_]+/g, " ").trim();
  return core ? core.replace(/\b\w/g, (c) => c.toUpperCase()) : host;
}
/**
 * The From header's display name made presentable, or null when it says nothing. Mail systems write names like
 * "No_Reply_CustomerService" or "REN.NoReply": separators become spaces, "CamelCase" splits, no-reply words go, and a
 * trailing department ("Customer Service", "Notifications", "Team") goes when a real name remains. Pure, for tests.
 */
export function cleanName(fromName: string): string | null {
  let n = fromName.replace(/^["'\s]+|["'\s]+$/g, "");
  if (!n || n.includes("@") || n.length > 80) return null;
  n = n.replace(/[_.]+/g, " ").replace(/\s+/g, " ").trim(); // no CamelCase split: "PayPal" and "McDonald" stay whole
  n = n.replace(/(^|\s)(do\s?not\s?reply|no\s?-?\s?reply|donotreply|noreply)(?=\s|$)/gi, " ").replace(/\s+(via|from)\s+.*$/i, "").replace(/\s+/g, " ").trim();
  const DEPT = /\s+(customer\s*service|customer\s*care|support|team|notifications?|alerts?|info|billing|service|services|mailer|updates?)$/i;
  if (/^(customer\s*(service|care)|support|team|notifications?|service)$/i.test(n)) return null; // only a department: use the organisation
  while (DEPT.test(n) && n.replace(DEPT, "").trim().length >= 2) n = n.replace(DEPT, "").trim();
  if (!n || GENERIC.test(n.replace(/\s/g, "")) || /^(customer\s+service|customer\s+care)$/i.test(n)) return null;
  return n.length > 60 ? null : n;
}

const g = globalThis as typeof globalThis & { __xaviourNames?: Map<string, { name: string; at: number }> };
const NAMES = (g.__xaviourNames ??= new Map());
const NAME_TTL = 24 * 3_600_000;

/** A name senderNames already learned for this address (same per-user cache and TTL), or null. Never reads Gmail. */
export function cachedName(user: { tenantId: string; userId: string }, address: string, now = Date.now()): string | null {
  const hit = NAMES.get(`${user.tenantId}|${user.userId}|${address.trim().toLowerCase()}`);
  return hit && now - hit.at < NAME_TTL ? hit.name : null;
}

export interface NameDeps { headers(user: AuthenticatedUser, accountId: string, ids: string[]): Promise<{ id: string; fromName: string; fromEmail: string }[]> }
const realNameDeps: NameDeps = {
  headers: async (user, accountId, ids) => fetchMetadataBatch(contextFor(await (await getVault()).requireOwnedAccount(user, accountId), await getBroker()), ids, ""),
};

/** Names for up to 80 cards: { situationId: name }. Cached per user and address for a day, in memory only. */
export async function senderNames(user: AuthenticatedUser, sys: Sys, situationIds: string[], deps: NameDeps = realNameDeps, now = Date.now()): Promise<Record<string, string>> {
  return namesRead(user, namesPlan(user, sys, situationIds, now), deps, now);
}
/** What the names read needs, copied out of the system (release 102: under the lock, no Gmail): cached names + the
 *  newest message of each card still to name. */
export interface NamesPlan { out: Record<string, string>; need: { accountId: string; objectId: string; address: string; ids: string[] }[] }
export function namesPlan(user: AuthenticatedUser, sys: Sys, situationIds: string[], now = Date.now()): NamesPlan {
  const out: Record<string, string> = {};
  const need = new Map<string, { accountId: string; objectId: string; address: string; ids: string[] }>();
  for (const id of situationIds.slice(0, 80)) {
    if (!sys.store.has(id)) continue;
    const e = sys.correlator.eventsOf(id).filter((x) => x.source === "gmail" && !sys.graph.isSelf(x.meta.author)).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0];
    if (!e) continue;
    const address = e.meta.author.trim().toLowerCase(), key = `${user.tenantId}|${user.userId}|${address}`;
    const hit = NAMES.get(key);
    if (hit && now - hit.at < NAME_TTL) { out[id] = hit.name; continue; }
    const w = need.get(address) ?? { accountId: e.providerRef.accountId, objectId: e.providerRef.objectId, address, ids: [] };
    w.ids.push(id); need.set(address, w);
  }
  return { out, need: [...need.values()] };
}
/** The Gmail half (release 102: outside the user lock, so the Brief's list read never queues behind 80 header reads). */
export async function namesRead(user: AuthenticatedUser, plan: NamesPlan, deps: NameDeps = realNameDeps, now = Date.now()): Promise<Record<string, string>> {
  const out = { ...plan.out };
  const byAccount = new Map<string, NamesPlan["need"]>();
  for (const w of plan.need) (byAccount.get(w.accountId) ?? byAccount.set(w.accountId, []).get(w.accountId)!).push(w);
  for (const [accountId, ws] of byAccount) {
    let heads: { id: string; fromName: string }[] = [];
    try { heads = await deps.headers(user, accountId, ws.map((w) => w.objectId)); } catch { heads = []; }
    for (const w of ws) {
      const h = heads.find((x) => x.id === w.objectId);
      const name = (h && cleanName(h.fromName)) || domainName(w.address);
      // Only a name Gmail answered for is cached; a failed read retries on the next page load.
      if (h) NAMES.set(`${user.tenantId}|${user.userId}|${w.address}`, { name, at: now });
      for (const id of w.ids) out[id] = name;
    }
  }
  return out;
}

/* ── Reply draft ── */
export interface DraftDeps { propose: typeof propose; execute: typeof execute }
const realDraftDeps: DraftDeps = { propose, execute };
const MAX_BODY = 4000;
const reasonOf = (r: { outcome?: string; status?: string }) => String(r.outcome ?? r.status ?? "FAILED").toUpperCase().replace(/[^A-Z_]/g, "_").slice(0, 40);

// Drafts already saved, per user, proposal and text: a second tap (or a retry after a slow answer) saves nothing new.
// The engine's own idempotency key cannot do it: every save is a new CREATE_DRAFT proposal (review of PR 18).
// Release 102: each saved draft keeps its review (the draft, its Gmail revision, the content hash) so "Approve and send"
// can send exactly that draft through composeSend.confirmSend, and a second tap gets the same review back.
export interface ReplyReview { draftProposalId: string; draftId: string; revision: string; threadId: string; contentHash: string }
const gd = globalThis as typeof globalThis & { __xaviourReplyReviews?: Map<string, ReplyReview | null> };
const SAVED = (gd.__xaviourReplyReviews ??= new Map());
const sha256 = (t: string) => createHash("sha256").update(t).digest("hex");
/** The review of a CREATE_DRAFT execution, or null when Gmail's references are missing (the draft is still saved). */
function reviewOf(proposalId: string, ex: { execution: { googleResourceRef?: unknown } }, to: string[], text: string): ReplyReview | null {
  const g = (ex.execution.googleResourceRef ?? {}) as { draftId?: string; messageId?: string; threadId?: string };
  return g.draftId && g.messageId && g.threadId ? { draftProposalId: proposalId, draftId: g.draftId, revision: g.messageId, threadId: g.threadId, contentHash: contentHashOf(to, "", sha256(text)) } : null;
}

/** The one message a reply answers: which account, thread and message, and the address it goes to (the message's own From). */
export interface ReplyTo { objectId: string; accountId: string; containerId: string; author: string }
/**
 * Save `text` as a Gmail draft answering exactly message `t`, in its thread, to its sender (shared by a card's
 * suggested reply and, release 109, a People conversation: briefThreadReply.ts). The recipient is the server's, and the
 * engine re-checks it against the thread's own headers; `target` is the message the page showed, so a reply written
 * for one message is never saved under a newer one. One draft per message and text: a second tap returns the first.
 */
export async function draftReplyTo(user: AuthenticatedUser, t: ReplyTo, text: string, target: unknown, deps: DraftDeps = realDraftDeps): Promise<ApiResult> {
  if (repliedFromXaviour(user, t.objectId)) return json(409, { error: "refused", reasons: ["ALREADY_REPLIED"] });
  // Bound to the message the page showed: if someone else has written since, the draft would answer the wrong person.
  if (target !== t.objectId) return json(409, { error: "refused", reasons: ["REPLY_CHANGED"] });
  const codes = composeGuard([{ name: t.author, address: t.author }], "Re", text);
  if (codes.length) return json(409, { error: "refused", reasons: codes });
  const saved = `${user.tenantId}|${user.userId}|s:${t.objectId}|${sha256(text)}`;
  if (SAVED.has(saved)) return json(200, { ok: true, already: true, review: SAVED.get(saved) ?? null });
  const proposed = await deps.propose(user, t.accountId, { action: { type: "CREATE_DRAFT", params: { threadId: t.containerId, inReplyToMessageId: t.objectId, to: [t.author], cc: [], subject: "", body: text } }, origin: "user" });
  if (!proposed.ok) return json(409, { error: "refused", reasons: [reasonOf(proposed)] });
  const ex = await deps.execute(user, proposed.proposal.id, { idempotencyKey: `vnext:suggested:${t.objectId}:${sha256(text).slice(0, 16)}`, clientBody: text });
  if (!ex.ok) return json(ex.status === "needs_reconcile" ? 202 : 409, { error: "refused", reasons: [reasonOf(ex)] });
  const review = reviewOf(proposed.proposal.id, ex, [t.author], text);
  SAVED.set(saved, review);
  console.log("[vnext] suggested reply draft saved");
  return json(200, { ok: true, review });
}

/** POST /api/vnext/situations/:id/reply-draft {body, proposalId}: the prepared reply the page showed, as edited, saved as a Gmail draft in its thread. */
export async function replyDraft(user: AuthenticatedUser, sys: Sys, situationId: string, body: unknown, deps: DraftDeps = realDraftDeps): Promise<ApiResult> {
  const text = typeof (body as { body?: unknown })?.body === "string" ? (body as { body: string }).body.replace(/\r\n/g, "\n").trim() : "";
  if (!text || text.length > MAX_BODY) return json(400, { error: "invalid_request", reasons: ["BODY"] });
  if (!sys.store.has(situationId)) return json(404, { error: "not_found" });
  // A suggested reply (briefStory.suggestedReply: no engine proposal): to the newest sender, in their thread.
  if ((body as { suggested?: unknown })?.suggested === true) {
    const t = replyTarget(sys, situationId);
    if (!t) return json(409, { error: "refused", reasons: ["NO_REPLY_TARGET"] });
    return draftReplyTo(user, t, text, (body as { target?: unknown })?.target, deps);
  }
  const p = sys.proposals.latest(situationId);
  if (!p || p.status !== "presented") return json(409, { error: "refused", reasons: ["NO_PREPARED_REPLY"] });
  // Bound to the reply the page showed: if the engine prepared another since (another person, another ask), refuse.
  if ((body as { proposalId?: unknown })?.proposalId !== p.id) return json(409, { error: "refused", reasons: ["REPLY_CHANGED"] });
  const anchor = sys.log.get(p.anchorEventId);
  if (repliedFromXaviour(user, anchor.providerRef.objectId)) return json(409, { error: "refused", reasons: ["ALREADY_REPLIED"] });
  const saved = `${user.tenantId}|${user.userId}|${p.id}|${createHash("sha256").update(text).digest("hex")}`;
  if (SAVED.has(saved)) return json(200, { ok: true, already: true, review: SAVED.get(saved) ?? null });
  const codes = composeGuard(p.action.to.map((a) => ({ name: a, address: a })), "Re", text);
  if (codes.length) return json(409, { error: "refused", reasons: codes });
  const proposed = await deps.propose(user, anchor.providerRef.accountId, {
    action: { type: "CREATE_DRAFT", params: { threadId: anchor.providerRef.containerId, inReplyToMessageId: anchor.providerRef.objectId, to: p.action.to, cc: [], subject: "", body: text } },
    origin: "user",
  });
  if (!proposed.ok) return json(409, { error: "refused", reasons: [reasonOf(proposed)] });
  // One draft per proposal and text: a double tap saves once.
  const key = `vnext:replydraft:${p.id}:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
  const ex = await deps.execute(user, proposed.proposal.id, { idempotencyKey: key, clientBody: text });
  if (!ex.ok) return json(ex.status === "needs_reconcile" ? 202 : 409, { error: "refused", reasons: [reasonOf(ex)] });
  const review = reviewOf(proposed.proposal.id, ex, p.action.to, text);
  SAVED.set(saved, review);
  console.log("[vnext] reply draft saved");
  return json(200, { ok: true, review });
}

/* ── Archive after unsubscribe ── */
export const UNSUB_LABEL = "Xaviour/Unsubscribed";
const MAX_MOVE = 100; // about 10 s of paced header reads, inside the page's request timeout
export interface ArchiveDeps {
  ctx(user: AuthenticatedUser, accountId: string): Promise<GoogleAccountContext>;
  list: typeof listMessageIds; heads: typeof fetchMetadataBatch; ensure: typeof ensureLabel; find: typeof findLabelId; modify: typeof batchModifyLabels;
}
const realArchiveDeps: ArchiveDeps = {
  ctx: async (user, accountId) => contextFor(await (await getVault()).requireOwnedAccount(user, accountId), await getBroker()),
  list: listMessageIds, heads: fetchMetadataBatch, ensure: ensureLabel, find: findLabelId, modify: batchModifyLabels,
};
/** Does this sender address belong to the domain (itself or a subdomain)? Pure. */
export const fromDomain = (address: string, domain: string) => { const h = (address.split("@")[1] ?? "").toLowerCase(); return h === domain || h.endsWith(`.${domain}`); };

/** Archive (or with `undo`, restore) up to 200 inbox messages from one sender domain for the account the offer came from. */
export async function archiveSender(user: AuthenticatedUser, accountId: string, domain: string, undo: boolean, deps: ArchiveDeps = realArchiveDeps): Promise<ApiResult> {
  const ctx = await deps.ctx(user, accountId);
  const labelId = undo ? await deps.find(ctx, UNSUB_LABEL) : await deps.ensure(ctx, UNSUB_LABEL);
  if (!labelId) return json(200, { moved: 0 });
  const q = undo ? `label:xaviour-unsubscribed from:${domain} -in:inbox` : `in:inbox from:${domain}`;
  const { ids } = await deps.list(ctx, q, MAX_MOVE);
  if (!ids.length) return json(200, { moved: 0 });
  // Gmail's search is loose ("from:jobs.ie" can match other senders): only messages whose From is that domain move.
  // Archiving keeps to the unsubscribed STREAM (review of PR 18): a message without a List-Unsubscribe header (a bank's
  // statement or alert from the same domain) or one the owner starred stays. Undo restores whatever carries the label.
  const ok = (await deps.heads(ctx, ids, "")).filter((m) => fromDomain(m.fromEmail, domain) && (undo || (m.hasListUnsubscribe && !m.labelIds.includes("STARRED")))).map((m) => m.id);
  for (let i = 0; i < ok.length; i += 50) {
    const chunk = ok.slice(i, i + 50);
    if (undo) await deps.modify(ctx, chunk, ["INBOX"], [labelId]); else await deps.modify(ctx, chunk, [labelId], ["INBOX"]);
  }
  console.log(`[vnext] ${undo ? "restored" : "archived"} ${ok.length} after unsubscribe`);
  return json(200, { moved: ok.length });
}
