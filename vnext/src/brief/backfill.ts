/**
 * Phase 6 backfill: which messages to give a Brief reading so the page can write a sentence for every open card.
 * One per card: the newest message from someone else, only for cards that are not quiet, never one already read
 * (stored or in this run), at most `limit`.
 * Two kinds, in this order (owner's ask, 16 Nov 2026: clear the old engine's "Needs you" backlog):
 *   1. every card the engine says needs the owner, whatever its age, oldest first, so a stale backlog of over-calls
 *      is re-read by the Brief reading (which then lowers or lapses what does not need him);
 *   2. other open cards from the last 14 days, newest first.
 * Release 113, order "newest" (a new user's first Brief): one list, newest first, so the first batch is the mail the
 *   user is most likely to open the page for; the backlog rule above then orders the paced background batches.
 * The daily model budget (XAVIOUR_VNEXT_MODEL_DAILY_USD) still bounds the spend; this only chooses. Pure, for tests.
 */
import { explainAttention } from "../attention.ts";
import type { Sys } from "../system.ts";
import type { XEvent } from "../types.ts";
import { isVip } from "./memoryRules.ts";

const DAYS_14 = 14 * 24 * 3_600_000;

export function backfillCandidates(sys: Sys, alreadyThisRun: ReadonlySet<string>, nowMs: number, limit: number, order: "backlog" | "newest" = "backlog"): XEvent[] {
  if (limit <= 0) return [];
  const needs: XEvent[] = [], recent: XEvent[] = [];
  for (const sit of sys.store.all(sys.session)) {
    const level = explainAttention(sys, sit).level;
    if (level === "quiet") continue;
    const newest = sys.correlator.eventsOf(sit.id).filter((e) => e.source === "gmail" && !sys.graph.isSelf(e.meta.author)).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0];
    if (!newest || sys.brief?.has(newest.id) || alreadyThisRun.has(newest.id)) continue;
    if (level === "needs_you") needs.push(newest);
    else if (Date.parse(newest.occurredAt) >= nowMs - DAYS_14) recent.push(newest);
  }
  // Release 114: mail from a "never wait" person is read before anything else, in either order (the sort is stable).
  const vipFirst = (list: XEvent[]) => (sys.vip?.size ? [...list].sort((a, b) => Number(isVip(sys.vip, b.meta.author)) - Number(isVip(sys.vip, a.meta.author))) : list);
  if (order === "newest") return vipFirst([...needs, ...recent].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))).slice(0, limit);
  // The backlog first and oldest first: the oldest "Needs you" cards are the likeliest over-calls and lapsed dates.
  needs.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  recent.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  return vipFirst([...needs, ...recent]).slice(0, limit);
}

/**
 * Release 113: run `fn` over the items a few at a time (at most `atOnce`, never more than 8), handing them out in
 * order. `stop()` true hands out nothing more; work already started finishes. `fn` must not throw.
 */
export async function eachAtOnce<T>(items: readonly T[], atOnce: number, stop: () => boolean, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  // With several at a time, the first item runs alone: the model provider's prompt cache is only readable once the
  // first answer has begun, so starting four together would pay to write the same cached instructions four times.
  if (Math.floor(atOnce) > 1 && items.length > 1 && !stop()) await fn(items[next++]!);
  const worker = async (): Promise<void> => { while (!stop() && next < items.length) await fn(items[next++]!); };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(8, Math.floor(atOnce) || 1)) }, worker));
}
