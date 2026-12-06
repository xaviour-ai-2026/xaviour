/**
 * Release 109 (owner's ask, 18 Nov 2026): reply to a conversation opened from People, in that conversation, with the
 * same composer a card has. Pilot owner only (the Brief page gate, in briefOutside.ts). Three steps, all Gmail work
 * outside the per-user lock:
 *   threadReplyTarget  which message a reply would answer: the newest one in the thread NOT written by the owner,
 *                      read from the thread's own headers (never from the page). An automated sender (no-reply,
 *                      notifications) cannot be answered; a thread with only the owner's mail has nothing to answer.
 *   suggest            the classic drafter's reply to that message (briefStory.suggestReply, asked by the owner).
 *   draft              the text, as the owner edited it, saved as a Gmail draft under that message
 *                      (briefActions.draftReplyTo: the same engine action, checks and review as a card's reply).
 * Sending stays where it was: POST /api/vnext/compose/send, after the page's five seconds to undo.
 * The page never names a recipient: it sends a thread id and the id of the message it showed, nothing else.
 */
import { isAutomatedAddress } from "../../../../vnext/src/consequence.ts";
import { contextFor, getBroker, type GoogleAccountContext } from "../google/accountContext";
import { needsReconnect, NOT_CONNECTED } from "../google/reconnect";
import { fetchThreadHeaders } from "../google/gmail";
import type { AuthenticatedUser } from "../identity";
import { getVault } from "../vault";
import { draftReplyTo, type ReplyTo } from "./briefActions";
import { repliedFromXaviour } from "./composeSend";
import { suggestReply, type ReplyState } from "./briefStory";

type Res = { status: number; body: unknown };
const MAX_BODY = 4000;
export type ThreadTarget = { state: "ok"; to: ReplyTo } | { state: Exclude<ReplyState, "ok"> };

/** Pure: the newest message from someone else decides (Gmail lists a thread oldest first). */
export function pickReplyTarget(messages: { id: string; from: { email: string }; labelIds?: string[] }[], selfEmail: string, accountId: string, threadId: string): ThreadTarget {
  const self = selfEmail.trim().toLowerCase();
  // Release 110: the owner's own mail is known by Gmail's Sent/Draft labels as well as by address (a send-as alias).
  const own = (m: { from: { email: string }; labelIds?: string[] }) => m.from.email.trim().toLowerCase() === self || (m.labelIds ?? []).some((l) => l === "SENT" || l === "DRAFT");
  const last = messages.filter((m) => m.from.email && !own(m)).at(-1);
  if (!last) return { state: "no_message" };
  if (isAutomatedAddress(last.from.email)) return { state: "no_reply_address" };
  return { state: "ok", to: { objectId: last.id, accountId, containerId: threadId, author: last.from.email.trim().toLowerCase() } };
}

export interface ThreadReplyDeps {
  ctx(user: AuthenticatedUser, accountId: string): Promise<GoogleAccountContext>;
  headers: typeof fetchThreadHeaders;
  suggest: typeof suggestReply;
  draft: typeof draftReplyTo;
}
const real: ThreadReplyDeps = {
  ctx: async (user, accountId) => contextFor(await (await getVault()).requireOwnedAccount(user, accountId), await getBroker()),
  headers: fetchThreadHeaders, suggest: suggestReply, draft: draftReplyTo,
};

/** The reply target of one conversation in the owner's own mailbox (a thread of another mailbox reads as empty). */
export async function threadReplyTarget(user: AuthenticatedUser, accountId: string, threadId: string, deps: ThreadReplyDeps = real): Promise<ThreadTarget> {
  const ctx = await deps.ctx(user, accountId);
  ctx.requireCapability("gmail");
  const headers = await deps.headers(ctx, threadId).catch((e: unknown) => { if ((e as { status?: number }).status === 404) return []; throw e; });
  return pickReplyTarget(headers, ctx.account.email, accountId, threadId);
}
const refusal = (t: Exclude<ThreadTarget, { state: "ok" }>): Res => ({ status: 409, body: { error: "refused", reasons: [t.state === "no_reply_address" ? "NO_REPLY_ADDRESS" : "NO_REPLY_TARGET"] } });
async function guarded(what: string, run: () => Promise<Res>): Promise<Res> {
  try { return await run(); } catch (err) {
    if (needsReconnect(err)) return NOT_CONNECTED;
    console.warn(`[vnext] thread ${what} failed (${err instanceof Error ? err.name : typeof err})`);
    return { status: 502, body: { error: "gmail_unavailable" } };
  }
}

/** POST /api/vnext/people/thread/suggested-reply {threadId}: a draft (or why none), the message it answers and its address. */
export function threadSuggest(user: AuthenticatedUser, accountId: string, threadId: string, deps: ThreadReplyDeps = real): Promise<Res> {
  return guarded("suggest", async () => {
    const t = await threadReplyTarget(user, accountId, threadId, deps);
    if (t.state !== "ok") return refusal(t);
    // Already answered from Xaviour (last 24 hours): say so before a draft is written, not when it is saved.
    if (repliedFromXaviour(user, t.to.objectId)) return { status: 409, body: { error: "refused", reasons: ["ALREADY_REPLIED"] } };
    const r = await deps.suggest(user, accountId, t.to.objectId, true);
    return r.status === 200 && r.body && typeof r.body === "object" ? { status: 200, body: { ...r.body, target: t.to.objectId, to: t.to.author } } : r;
  });
}

/** POST /api/vnext/people/thread/reply-draft {threadId, target, body}: saved under that message; returns the send review. */
export function threadDraft(user: AuthenticatedUser, accountId: string, threadId: string, body: unknown, deps: ThreadReplyDeps = real): Promise<Res> {
  const raw = (body as { body?: unknown } | null)?.body, text = typeof raw === "string" ? raw.replace(/\r\n/g, "\n").trim() : "";
  if (!text || text.length > MAX_BODY) return Promise.resolve({ status: 400, body: { error: "invalid_request", reasons: ["BODY"] } });
  return guarded("draft", async () => {
    const t = await threadReplyTarget(user, accountId, threadId, deps);
    if (t.state !== "ok") return refusal(t);
    return deps.draft(user, t.to, text, (body as { target?: unknown } | null)?.target);
  });
}
