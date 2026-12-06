/**
 * Gmail follow-through (21 Nov 2026, owner's ask): finishing a card in the Brief also tidies it in Gmail.
 *
 * When the user closes a card for good (Done, Settled, Already handled, Not relevant), the messages of that card that
 * are still in the inbox are archived under the label "Xaviour/Done" and marked read. Pressing Undo (the card's
 * "bring back") puts exactly those messages back: into the inbox, and unread again if they were unread.
 *
 * Why it goes through the action engine (server/actions) and not a direct label call: the engine re-reads each message
 * just before it writes (so a message already archived or already read is left alone), records exactly which messages
 * it changed, and can reverse exactly those. That record is what makes Undo exact.
 *
 * Rules:
 *   - Only the messages the card already knew. A reply that arrived after the card was built is not touched, so the
 *     conversation stays in the inbox because of it and the user sees it.
 *   - Only messages from other people. The user's own sent mail is never relabelled.
 *   - It never fails or delays the click: it starts after the answer has been decided, outside the user's lock, and
 *     every failure (Gmail away, account needs reconnecting) is logged by name only. The card is done either way.
 *   - A starred message is never archived or marked read: the star is the user's own "keep this in front of me".
 *   - Nothing is deleted and nothing goes to Trash.
 *   - Off unless XAVIOUR_VNEXT_GMAIL_FOLLOW is exactly "on", only for Brief users, and ONLY after the user has said
 *     yes to the one-time notice (22 Nov 2026): users.preferences.gmailFollow must be exactly true. Not answered yet
 *     or switched off in Settings (false) both mean Gmail is left alone.
 *   - Undo is exact after a restart or a deploy too (22 Nov 2026): what was changed is read back from the action
 *     engine's own records (action_executions), not from this process's memory. The records name the card by its
 *     durable key, never by sit-N (that number is dealt again on every rebuild), and only the card's LATEST close is
 *     reversed: an earlier close that was never undone stays as the user left it.
 * No email content is logged: counts only.
 */
import { execute, propose, undo } from "../actions/engine";
import { listFollowExecutions } from "../actions/repository";
import { contextFor, getBroker } from "../google/accountContext";
import { fetchMetadataBatch, findLabelId } from "../google/gmail";
import { getVault } from "../vault";
import { followStored } from "./briefPrefs";
import type { AuthenticatedUser } from "../identity";
import type { Sys } from "../../../../vnext/src/system.ts";
import { situationKeyOf, type IdMap } from "../../../../vnext/src/state/durable.ts";
import { briefPageFor } from "./briefShadow";

type Env = Record<string, string | undefined>;
export const FOLLOW_LABEL = "Xaviour/Done";
const MAX_IDS = 100;   // the engine's own limit per action

export const followOn = (user: { tenantId: string; userId: string }, env: Env = process.env): boolean => env.XAVIOUR_VNEXT_GMAIL_FOLLOW === "on" && briefPageFor(user, env);

/** Pure: does this request close the card for good ("close"), bring it back ("reopen"), or neither? */
export function followKind(verb: string, body: unknown): "close" | "reopen" | null {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (verb === "decision") return (b.action === "acknowledge" && b.close === true) || b.action === "confirm_settled" ? "close" : null;
  if (verb === "correction") return b.correction === "already_handled" || b.correction === "not_important" ? "close" : b.correction === "this_is_mine" ? "reopen" : null;
  return null;
}

/** Pure: may Gmail be changed for this user? Only after an explicit yes to the one-time notice (22 Nov 2026). */
export const followAgreed = (prefs: { gmailFollow?: unknown }): boolean => prefs.gmailFollow === true;

export interface FollowPlan { accountId: string; messageIds: string[] }
/**
 * Pure: which Gmail messages belong to this card. Messages from other people only, one account (the newest message's),
 * newest first, at most the engine's limit. Null when the card has no Gmail message (a calendar-only card).
 */
export function followPlan(sys: Sys, situationId: string): FollowPlan | null {
  const mail = sys.correlator.eventsOf(situationId).filter((e) => e.source === "gmail" && !sys.graph.isSelf(e.meta.author)).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  const accountId = mail[0]?.providerRef.accountId;
  if (!accountId) return null;
  const messageIds = [...new Set(mail.filter((e) => e.providerRef.accountId === accountId).map((e) => e.providerRef.objectId))].slice(0, MAX_IDS);
  return messageIds.length ? { accountId, messageIds } : null;
}

/** read: each message's live labels, and the id of our label if the mailbox has one (it is never created by a read).
 *  allowed: the user said yes to the notice and has not switched it off; a failure to read it means "no".
 *  recorded: the stored, not yet reversed steps of a card's latest close (by durable card key), oldest first; null
 *  when the records cannot be read. */
export interface FollowDeps {
  propose: typeof propose; execute: typeof execute; undo: typeof undo; now: () => number;
  read(user: AuthenticatedUser, accountId: string, ids: string[]): Promise<{ rows: { id: string; labelIds: string[] }[]; labelId: string | null }>;
  allowed(user: AuthenticatedUser): Promise<boolean>;
  recorded(user: AuthenticatedUser, cardKey: string): Promise<string[] | null>;
}
const real: FollowDeps = {
  propose, execute, undo, now: Date.now,
  read: async (user, accountId, ids) => {
    const account = await (await getVault()).requireOwnedAccount(user, accountId), ctx = contextFor(account, await getBroker());
    const rows = (await fetchMetadataBatch(ctx, ids, account.email)).map((m) => ({ id: m.id, labelIds: m.labelIds }));
    return { rows, labelId: (await findLabelId(ctx, FOLLOW_LABEL)) ?? null };
  },
  allowed: async (user) => followAgreed({ gmailFollow: await followStored(user) }),   // read fresh, never from the one-minute cache: a "no" holds at once
  recorded: (user, cardKey) => listFollowExecutions(user, cardKey).catch(() => null),
};

/** What was changed for one card in this process. Undo reads the stored records first (they survive a restart); this
 *  is only the stand-in when the records cannot be read, and it keeps the work for one card in order. */
interface Done { executions: string[]; chain: Promise<void> }
const g = globalThis as typeof globalThis & { __xaviourFollow?: Map<string, Done> };
const done = (g.__xaviourFollow ??= new Map());
const keyOf = (u: { tenantId: string; userId: string }, situationId: string) => `${u.tenantId}|${u.userId}|${situationId}`;
const KEEP = 2000;

async function run(user: AuthenticatedUser, plan: FollowPlan, type: "ARCHIVE_MESSAGE" | "MARK_READ" | "UNARCHIVE_MESSAGE", stamp: string, deps: FollowDeps): Promise<{ id: string | null; changed: number }> {
  const params = type === "MARK_READ" ? { messageIds: plan.messageIds } : { messageIds: plan.messageIds, label: FOLLOW_LABEL };
  const proposed = await deps.propose(user, plan.accountId, { action: { type, params } as never, origin: "user" });
  if (!proposed.ok) return { id: null, changed: 0 };
  const ex = await deps.execute(user, proposed.proposal.id, { idempotencyKey: `vnext:follow:${stamp}:${type}` });
  if (!ex.ok) return { id: null, changed: 0 };
  return { id: ex.execution.id, changed: ex.status === "executed" ? ex.executedIds.length : 0 };
}

/** Archive and mark read. Never throws. Returns what changed (for tests and the log). */
export async function followClose(user: AuthenticatedUser, situationId: string, plan: FollowPlan, deps: FollowDeps = real, cardKey: string | null = null): Promise<{ archived: number; read: number; starred: number }> {
  const key = keyOf(user, situationId), stamp = `${cardKey ?? `unkeyed-${situationId}`}:${deps.now()}`, out = { archived: 0, read: 0, starred: 0 }, executions: string[] = [];
  try {
    if (!(await deps.allowed(user).catch(() => false))) return out;   // not agreed to yet, or switched off in Settings
    // A starred message stays exactly as it is (review of 21 Nov): one live read of the labels before anything is written.
    const live = await deps.read(user, plan.accountId, plan.messageIds);
    const starred = new Set(live.rows.filter((m) => m.labelIds.includes("STARRED")).map((m) => m.id));
    const ids = plan.messageIds.filter((id) => !starred.has(id));
    out.starred = starred.size;
    if (ids.length) {
      const todo = { accountId: plan.accountId, messageIds: ids };
      const a = await run(user, todo, "ARCHIVE_MESSAGE", stamp, deps);
      if (a.id && a.changed) executions.push(a.id);
      out.archived = a.changed;
      const r = await run(user, todo, "MARK_READ", stamp, deps);
      if (r.id && r.changed) executions.push(r.id);
      out.read = r.changed;
    }
    console.log(`[vnext] gmail follow: ${out.archived} archived, ${out.read} marked read${out.starred ? `, ${out.starred} starred left alone` : ""}`);
  } catch (err) { console.warn(`[vnext] gmail follow failed (${err instanceof Error ? err.name : typeof err})`); }
  // What was changed is added to what is remembered (a second close that changed nothing must not erase the first).
  const entry = done.get(key);
  if (entry && executions.length) entry.executions = [...entry.executions, ...executions];
  return out;
}

/** Put back what followClose changed for this card. Never throws. */
export async function followReopen(user: AuthenticatedUser, situationId: string, plan: FollowPlan | null, deps: FollowDeps = real, cardKey: string | null = null): Promise<{ reversed: number; fallback: boolean; left: number }> {
  const key = keyOf(user, situationId), left: string[] = [];
  let reversed = 0, fallback = false;
  try {
    // The stored records are the truth (they survive a restart or a deploy); this process's memory only stands in
    // when they cannot be read. A step already reversed is no longer listed, so nothing is undone twice.
    const known = (cardKey ? await deps.recorded(user, cardKey).catch(() => null) : null) ?? done.get(key)?.executions ?? [];
    // Newest first: unread comes back before the message returns to the inbox. One that cannot be reversed now (Gmail
    // away, account needs reconnecting) stays remembered, so pressing Undo again tries it again.
    for (const id of [...known].reverse()) {
      let ok = false;
      try { ok = (await deps.undo(user, id) as { ok?: boolean }).ok === true; } catch { ok = false; }
      if (ok) reversed++; else left.unshift(id);
    }
    if (!known.length && plan) {
      // Nothing on record (the card was never closed through this feature, or the records could not be read). Bring back ONLY
      // messages that carry our own label and are out of the inbox: mail the user archived by hand, or that Tidy filed,
      // does not carry it and is never touched. If the mailbox has no such label, there is nothing of ours to undo.
      const live = await deps.read(user, plan.accountId, plan.messageIds);
      const ours = live.labelId ? live.rows.filter((m) => m.labelIds.includes(live.labelId!) && !m.labelIds.includes("INBOX") && !m.labelIds.includes("TRASH") && !m.labelIds.includes("SPAM")).map((m) => m.id) : [];
      if (ours.length) { fallback = true; reversed = (await run(user, { accountId: plan.accountId, messageIds: ours }, "UNARCHIVE_MESSAGE", `${situationId}:${deps.now()}`, deps)).changed ? 1 : 0; }
    }
    if (reversed) console.log(`[vnext] gmail follow undone${fallback ? " (by label)" : ""}`);
    if (left.length) console.warn(`[vnext] gmail follow undo incomplete: ${left.length} step(s) kept for another try`);
  } catch (err) { console.warn(`[vnext] gmail follow undo failed (${err instanceof Error ? err.name : typeof err})`); }
  const entry = done.get(key);
  if (entry) entry.executions = left;
  return { reversed, fallback, left: left.length };
}

/**
 * Called by the route once a decision or correction has been applied and journaled. Decides whether Gmail should
 * follow, plans it from the user's own cards, and starts it WITHOUT waiting: the Gmail calls run after the route has
 * answered (it never waits on them, and nothing here holds the lock). Work for one card is kept in order, so an Undo pressed right after Done waits
 * for the archive to finish before reversing it. Returns the promise for tests.
 */
export function afterDecision(user: AuthenticatedUser, sys: Sys, verb: string, situationId: string, body: unknown, env: Env = process.env, deps: FollowDeps = real, ids: IdMap | null = null): Promise<void> | null {
  if (!followOn(user, env)) return null;
  const kind = followKind(verb, body);
  if (!kind) return null;
  const plan = followPlan(sys, situationId);
  if (kind === "close" && !plan) return null;
  // The card's durable key, taken now (the card's number may name another card after a rebuild). None without durable state.
  const cardKey = ids ? situationKeyOf(sys, ids, situationId) : null;
  const key = keyOf(user, situationId), entry = done.get(key) ?? { executions: [], chain: Promise.resolve() };
  if (!done.has(key)) { if (done.size >= KEEP) done.delete(done.keys().next().value as string); done.set(key, entry); }
  entry.chain = entry.chain.then(() => new Promise<void>((ok) => setTimeout(ok, 0))).then(async () => { if (kind === "close") await followClose(user, situationId, plan!, deps, cardKey); else await followReopen(user, situationId, plan, deps, cardKey); }).catch(() => undefined);
  return entry.chain;
}
/** Tests: forget what was remembered. */
export function resetFollow(): void { done.clear(); }
