/**
 * Release 102: the Brief page's Gmail reads, moved OUTSIDE the per-user lock.
 * Root cause (17 Nov logs): every /api/vnext request runs under one per-user lock, and three routes read Gmail while
 * holding it: sender names (up to 80 From headers), the original email ("Read the email") and nothing yet for People.
 * The list read queued behind them past the page's 15 s limit ("Xaviour couldn't read your brief"), and Done, the
 * insight and the email waited too. Here only a plan (which message, which account) is copied out of the system under
 * the lock; Gmail is read after it is released, exactly as the Focus insight already does (cardInsight.ts).
 *   POST /api/vnext/names                               sender names: plan under the lock, From headers after
 *   GET  /api/vnext/situations/:id/source/:handle       the original email; handle "latest" = the card's newest message
 *   POST /api/vnext/people/threads {address}            People (release 102): a person's recent conversations from
 *                                                       Gmail itself, headers only (subject, date, size), never stored
 *   POST /api/vnext/people/thread {threadId}            People (release 107): the newest message of one of those
 *                                                       conversations, for the reader (same read as the card's email)
 *   POST /api/vnext/people/thread/suggested-reply|reply-draft|rewrite   People (release 109): reply in that conversation
 *                                                       (briefThreadReply.ts); the recipient is read from the thread
 * Pilot owner only (the Brief page gate), except the source route, which every V4 reader already had.
 */
import type { AuthenticatedUser } from "../identity";
import { contextFor, getBroker } from "../google/accountContext";
import { needsReconnect, NOT_CONNECTED } from "../google/reconnect";
import { fetchThreadSummary, listThreadIds } from "../google/gmail";
import { getVault } from "../vault";
import { namesPlan, namesRead } from "./briefActions";
import { replyState } from "./briefStory";
import { threadDraft, threadReplyTarget, threadSuggest } from "./briefThreadReply";
import { rewriteRoute } from "./ask";
import { rewriteRequestOf, TONE_INSTRUCTIONS } from "./cardInsight";
import { withUserLock, type UserSystem } from "./data";
import { readOriginal, sourceRefOf, type SourceRef } from "./v4Data";

type Res = { status: number; body: unknown };
export interface OutsideDeps {
  load(user: AuthenticatedUser): Promise<UserSystem | null>;
  /** Test seams: when set, the route keeps its old single-phase form under the lock. */
  source?(user: AuthenticatedUser, loaded: UserSystem, situationId: string, handle: string): Promise<Res>;
  senderNames?(user: AuthenticatedUser, sys: UserSystem["sys"], ids: string[]): Promise<Record<string, string>>;
  readSource?(user: AuthenticatedUser, ref: SourceRef): Promise<Res>;
  personThreads?(user: AuthenticatedUser, accountId: string, address: string): Promise<Res>;
  threadMessage?(user: AuthenticatedUser, accountId: string, threadId: string): Promise<Res>;
  threadTarget?: typeof threadReplyTarget; threadSuggest?: typeof threadSuggest; threadDraft?: typeof threadDraft; rewrite?: typeof rewriteRoute;
}
// Letters, digits and . _ % + - only (review of 102): no braces, brackets, colons or spaces, so the address can never add
// a Gmail search operator. It arrives in the request body, never the URL (no access log ever holds it).
const ADDRESS = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,6}\.[a-z]{2,24}$/i;

/** One of the routes above, or null when the request is not one of them. `briefPage`: the pilot gate's answer. */
export async function outsideLock(user: AuthenticatedUser, method: string, url: URL, body: unknown, deps: OutsideDeps, briefPage: boolean): Promise<Res | null> {
  if (url.pathname === "/api/vnext/names") {
    if (!briefPage) return null;   // the caller answers 404
    if (method !== "POST") return { status: 405, body: { error: "method_not_allowed" } };
    const ids = Array.isArray((body as { situationIds?: unknown })?.situationIds) ? ((body as { situationIds: unknown[] }).situationIds).filter((x): x is string => typeof x === "string" && /^[a-z]+-\d{1,9}$/.test(x)) : [];
    if (deps.senderNames) return withUserLock(user, async () => { const l = await deps.load(user); return l ? { status: 200, body: { names: await deps.senderNames!(user, l.sys, ids) } } : NOT_CONNECTED; });
    const plan = await withUserLock(user, async () => { const l = await deps.load(user); return l ? namesPlan(user, l.sys, ids) : null; });
    return plan ? { status: 200, body: { names: await namesRead(user, plan) } } : NOT_CONNECTED;
  }
  const src = method === "GET" ? /^\/api\/vnext\/situations\/([a-z]+-\d{1,9})\/source\/(ev:evt-\d{1,9}|latest)$/.exec(decodeURIComponent(url.pathname)) : null;
  if (src) {
    if (deps.source && src[2] !== "latest") return withUserLock(user, async () => { const l = await deps.load(user); return l ? deps.source!(user, l, src[1]!, src[2]!) : NOT_CONNECTED; });
    // Release 108: the card's own email ("latest") also says whether its sender can be replied to (briefStory.replyState),
    // read from the loaded system under the same lock; the Gmail read still runs after the lock is released.
    const got = await withUserLock(user, async () => {
      const l = await deps.load(user); if (!l) return NOT_CONNECTED;
      const ref = sourceRefOf(l, src[1]!, src[2]!);
      return "status" in ref ? ref : { ref, reply: src[2] === "latest" ? replyState(l.sys, src[1]!) : null };
    });
    if ("status" in got) return got;
    const r = await (deps.readSource ?? readOriginal)(user, got.ref);
    return got.reply && r.status === 200 && r.body && typeof r.body === "object" ? { status: 200, body: { ...r.body, reply: got.reply } } : r;
  }
  if (url.pathname === "/api/vnext/people/threads") {
    if (!briefPage) return null;
    if (method !== "POST") return { status: 405, body: { error: "method_not_allowed" } };
    const raw = (body as { address?: unknown } | null)?.address;
    const address = (typeof raw === "string" ? raw : "").trim().toLowerCase();
    if (!ADDRESS.test(address)) return { status: 400, body: { error: "invalid_request", reasons: ["ADDRESS"] } };
    const accountId = await withUserLock(user, async () => (await deps.load(user))?.sys.accounts[0]?.accountId ?? null);
    if (!accountId) return NOT_CONNECTED;
    return (deps.personThreads ?? personThreads)(user, accountId, address);
  }
  if (url.pathname === "/api/vnext/people/thread") {
    if (!briefPage) return null;
    if (method !== "POST") return { status: 405, body: { error: "method_not_allowed" } };
    const raw = (body as { threadId?: unknown } | null)?.threadId, threadId = typeof raw === "string" ? raw.trim() : "";
    if (!THREAD_ID.test(threadId)) return { status: 400, body: { error: "invalid_request", reasons: ["THREAD"] } };
    const accountId = await withUserLock(user, async () => (await deps.load(user))?.sys.accounts[0]?.accountId ?? null);
    if (!accountId) return NOT_CONNECTED;
    // Release 109: the conversation also says whether it can be replied to (as a card's email does).
    const [r, t] = await Promise.all([(deps.threadMessage ?? threadMessage)(user, accountId, threadId), (deps.threadTarget ?? threadReplyTarget)(user, accountId, threadId).catch(() => null)]);
    return t && r.status === 200 && r.body && typeof r.body === "object" ? { status: 200, body: { ...r.body, reply: t.state } } : r;
  }
  // Release 109 (briefThreadReply.ts): reply to a People conversation, in that conversation. The page sends a thread id
  // (and, to save, the id of the message it showed and the text); the recipient is always read from the thread itself.
  const tr = /^\/api\/vnext\/people\/thread\/(suggested-reply|reply-draft|rewrite)$/.exec(url.pathname);
  if (tr) {
    if (!briefPage) return null;
    if (method !== "POST") return { status: 405, body: { error: "method_not_allowed" } };
    if (tr[1] === "rewrite") {
      // A tone pill on that reply: only a fixed tone name is accepted (the server holds the instruction text).
      const q = rewriteRequestOf(body);
      if (!q || !("tone" in q)) return { status: 400, body: { error: "invalid_request", reasons: ["REWRITE"] } };
      const out = await (deps.rewrite ?? rewriteRoute)(user, { body: q.body, instruction: TONE_INSTRUCTIONS[q.tone] }, undefined);
      return out.ok ? { status: 200, body: { body: out.body } } : { status: out.error === "no_model" ? 503 : out.error === "budget" ? 429 : 502, body: { error: out.error } };
    }
    const raw = (body as { threadId?: unknown } | null)?.threadId, threadId = typeof raw === "string" ? raw.trim() : "";
    if (!THREAD_ID.test(threadId)) return { status: 400, body: { error: "invalid_request", reasons: ["THREAD"] } };
    const accountId = await withUserLock(user, async () => (await deps.load(user))?.sys.accounts[0]?.accountId ?? null);
    if (!accountId) return NOT_CONNECTED;
    return tr[1] === "suggested-reply" ? (deps.threadSuggest ?? threadSuggest)(user, accountId, threadId) : (deps.threadDraft ?? threadDraft)(user, accountId, threadId, body);
  }
  return null;
}

const THREAD_ID = /^[0-9a-f]{8,32}$/i;   // a Gmail thread id: hexadecimal, never a path or a query

/** The newest message of one conversation in the owner's own mailbox, read for a person (never stored or logged). */
export async function threadMessage(user: AuthenticatedUser, accountId: string, threadId: string): Promise<Res> {
  try {
    const ctx = contextFor(await (await getVault()).requireOwnedAccount(user, accountId), await getBroker());
    ctx.requireCapability("gmail");
    const t = await fetchThreadSummary(ctx, threadId);
    if (!t) return { status: 404, body: { error: "not_found" } };
    return readOriginal(user, { accountId, objectId: t.latestId, containerId: threadId, handle: `gm:${threadId}` });
  } catch (err) {
    if (needsReconnect(err)) return NOT_CONNECTED;
    console.warn(`[vnext] person thread failed (${err instanceof Error ? err.name : typeof err})`);
    return { status: 502, body: { error: "gmail_unavailable" } };
  }
}

const THREADS = 8;
/** A person's newest conversations in the last 12 months (from or to them), headers only; nothing stored or logged. */
export async function personThreads(user: AuthenticatedUser, accountId: string, address: string): Promise<Res> {
  try {
    const ctx = contextFor(await (await getVault()).requireOwnedAccount(user, accountId), await getBroker());
    ctx.requireCapability("gmail");
    // The address is checked above (no spaces, quotes or operators), so it cannot widen the search.
    const { ids } = await listThreadIds(ctx, `{from:${address} to:${address} cc:${address}} newer_than:12m -in:spam -in:trash`, THREADS);
    const threads = (await Promise.all(ids.map((id) => fetchThreadSummary(ctx, id).catch(() => null)))).filter((t): t is NonNullable<typeof t> => !!t);
    return { status: 200, body: { address, threads: threads.sort((a, b) => b.latestAt.localeCompare(a.latestAt)).map((t) => ({ threadId: t.threadId, subject: t.subject || "(no subject)", latestAt: t.latestAt, messages: t.messages })) } };
  } catch (err) {
    if (needsReconnect(err)) return NOT_CONNECTED;
    console.warn(`[vnext] person threads failed (${err instanceof Error ? err.name : typeof err})`);
    return { status: 502, body: { error: "gmail_unavailable" } };
  }
}
