/**
 * Brief page, Focus intelligence (owner-approved plan, 16 Nov 2026, items D–F). Pilot owner only (the routes gate it).
 *   storyOf         the storyline beyond one card: other cards from the same organisation (orgAlias, last 120 days,
 *                   open first) and what the owner and Xaviour did on this card (the decision journal). Titles masked.
 *   suggestedReply  a reply for an email from a person or an invitation when the engine has not prepared one: the
 *                   classic drafter (server/pipeline/drafts.ts: pseudonymised context, its own reply gate, its own
 *                   budget, no send path), pointed at the newest message from someone else, never at an automated
 *                   address. Saving it goes through briefActions.replyDraft (a Gmail draft in that thread).
 *   dayOffsetFor    which calendar day a card is about (its event or due date), as an offset from today (bounded).
 */
import { maskTitle } from "../../../../vnext/src/clientProjection.ts";
import { isAutomatedAddress } from "../../../../vnext/src/consequence.ts";
import { orgAlias } from "../../../../vnext/src/brief/likelySettled.ts";
import type { Sys } from "../../../../vnext/src/system.ts";
import type { XEvent } from "../../../../vnext/src/types.ts";
import { contextFor, getBroker } from "../google/accountContext";
import type { AuthenticatedUser } from "../identity";
import { fetchMessagesById } from "../google/gmail";
import { getOrPrepareDraft, heldMessages, holdMessages } from "../pipeline/drafts";
import { appTimezone, zonedDate } from "../time/appTimezone";
import { getVault } from "../vault";
import { needsReconnect } from "../google/reconnect";

export interface StoryCard { situationId: string; title: string; at: string; open: boolean }
const DAYS_120 = 120 * 24 * 3_600_000;

// Release 110: mail the owner SENT (Gmail's Sent label) is never inbound, even from an alias the engine does not know.
const inbound = (sys: Sys, id: string): XEvent[] => sys.correlator.eventsOf(id).filter((e) => e.source === "gmail" && e.type !== "message.sent" && !sys.graph.isSelf(e.meta.author)).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));

/** Up to six other cards from the same organisation in the last 120 days, open first, newest first. Pure. */
export function relatedCards(sys: Sys, situationId: string): StoryCard[] {
  if (!sys.store.has(situationId)) return [];
  const last = inbound(sys, situationId).at(-1);
  const org = last ? orgAlias(last.meta.author) : "";
  if (!org) return [];
  const since = sys.clock.nowMs() - DAYS_120, out: StoryCard[] = [];
  for (const sit of sys.store.all(sys.session)) {
    if (sit.id === situationId || sit.state === "merged") continue;
    const ev = inbound(sys, sit.id).filter((e) => orgAlias(e.meta.author) === org);
    const newest = ev.at(-1);
    if (!newest || Date.parse(newest.occurredAt) < since) continue;
    out.push({ situationId: sit.id, title: maskTitle(sit.title), at: newest.occurredAt, open: sit.state !== "resolved" });
  }
  return out.sort((a, b) => Number(b.open) - Number(a.open) || b.at.localeCompare(a.at)).slice(0, 6);
}

/** The message a suggested reply answers: the newest from someone else, if it can receive a reply. Pure. */
export function replyTarget(sys: Sys, situationId: string): { objectId: string; accountId: string; containerId: string; author: string } | null {
  if (!sys.store.has(situationId)) return null;
  const e = inbound(sys, situationId).at(-1);
  if (!e || isAutomatedAddress(e.meta.author)) return null;
  return { objectId: e.providerRef.objectId, accountId: e.providerRef.accountId, containerId: e.providerRef.containerId, author: e.meta.author };
}

/**
 * Can the owner reply by email to this card's newest message from someone else? The page asks before it offers Reply,
 * so a no-reply sender is said on the button instead of opening a composer that cannot work. Pure.
 *   ok                a person's (or a monitored) address: an in-thread reply can be drafted
 *   no_reply_address  the sender is automated (no-reply, notifications): they cannot receive replies
 *   no_message        nobody else has written in this conversation yet (only the owner's own mail)
 */
export type ReplyState = "ok" | "no_reply_address" | "no_message";
export function replyState(sys: Sys, situationId: string): ReplyState {
  if (!sys.store.has(situationId)) return "no_message";
  const e = inbound(sys, situationId).at(-1);
  return !e ? "no_message" : isAutomatedAddress(e.meta.author) ? "no_reply_address" : "ok";
}

/** The calendar day a card is about, as an offset from today (-1 … 60), or null. `today` is the owner's YYYY-MM-DD. */
export function dayOffsetFor(date: string | null | undefined, today: string): number | null {
  if (!date || !/^\d{4}-\d{2}-\d{2}/.test(date)) return null;
  const d = Math.round((Date.parse(`${date.slice(0, 10)}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000);
  return Number.isFinite(d) && d >= -1 && d <= 60 ? d : null;
}

/** Today's date (YYYY-MM-DD) in the owner's timezone (server/time/appTimezone.ts), for dayOffsetFor. */
export function todayInAppZone(now = Date.now()): string {
  const d = zonedDate(now, appTimezone());
  return `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
}

const THREAD_CONTEXT = 6;   // other messages of the conversation read for the drafter (bounded: full bodies)
/** The Gmail ids of a card's conversation with the reply target's thread, oldest first (for suggestReply). Pure. */
export function threadMessageIds(sys: Sys, situationId: string, containerId: string): string[] {
  return sys.correlator.eventsOf(situationId).filter((e) => e.source === "gmail" && e.providerRef?.containerId === containerId && e.providerRef.objectId)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)).map((e) => e.providerRef.objectId);
}
/** POST …/suggested-reply: the classic drafter's reply to one Gmail message (`d-<id>`), or why there is none.
 *  `asked` (release 108): the owner pressed Reply themself, so the drafter's "no reply needed" gate does not apply
 *  (its own override for an explicit request); there is still no send path here. */
export async function suggestReply(user: AuthenticatedUser, accountId: string, objectId: string, asked = false, threadIds: string[] = []): Promise<{ status: number; body: unknown }> {
  try {
    const ctx = contextFor(await (await getVault()).requireOwnedAccount(user, accountId), await getBroker());
    // Release 110: the rest of the conversation (newest few, the owner's own replies among them) is read first, so the
    // drafter knows what ME already said and which side ME is on. Held in session memory only, like every body it reads.
    const others = threadIds.filter((id) => id !== objectId && !heldMessages(user).some((m) => m.id === id)).slice(-THREAD_CONTEXT);
    if (others.length) holdMessages(await fetchMessagesById(ctx, others, ctx.account.email).catch(() => []), user);
    const d = await getOrPrepareDraft(ctx, `d-${objectId}`, asked ? { overrideGate: true } : {}, user);
    // The message the reply answers goes back with it, so saving is bound to exactly that message (briefActions).
    // Release 108: with no draft the target still goes back, so the owner can write the reply themself, in that thread.
    return d.status === "ready" ? { status: 200, body: { body: d.body, target: objectId } } : { status: 200, body: { none: true, note: d.note ?? null, target: objectId } };
  } catch (err) {
    if (needsReconnect(err)) throw err;   // the route answers 409 "Reconnect Google" (http.ts), not a calm "no draft"
    // A failed read or model call prepares nothing; the page says so calmly. Only the error's kind is logged.
    console.warn(`[vnext] suggested reply failed (${err instanceof Error ? err.name : typeof err})`);
    return { status: 200, body: { none: true, note: "Xaviour couldn’t prepare a reply this time.", target: objectId } };
  }
}
