/**
 * The one gate and the one recorder every model call goes through, so both daily limits hold everywhere:
 *   - the service-wide ceiling (spendCeiling.ts, default 25 USD/day), and
 *   - each user's own cap (XAVIOUR_VNEXT_MODEL_DAILY_USD, default 1 USD/day).
 * Why this file exists (audit, 6 Dec 2026): the older model routes (Review adjudication, the classic drafter, the old
 * Ask, compose shaping) only had a per-run budget and wrote no spend row, so neither daily limit saw them; and a spend
 * row that could not be written was dropped silently, which left both limits blind to money already spent.
 * Rules here:
 *   - fail closed: no readable total (service-wide or the user's own) means no model call;
 *   - a spend row that cannot be written is never lost: it is logged as an error and counted in this process
 *     against that user and the service until the day turns.
 */
import type { ModelUsageRow } from "../../../../vnext/src/shadow/store.ts";
import { PgStateStore } from "../../../../vnext/src/state/pgStateStore.ts";
import { withTenantTransaction } from "../db";
import { globalBudget, noteSpend, noteUnrecorded, type GlobalBudget } from "./spendCeiling";

type Who = { tenantId: string; userId: string };
type Env = Record<string, string | undefined>;

/** The user's daily cap; a value that is not a positive number falls back to 1 USD, never to "no cap". */
export function userCapUsd(env: Env = process.env): number {
  const n = Number(env.XAVIOUR_VNEXT_MODEL_DAILY_USD);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

// Spend whose row could not be written, per user and day. On globalThis: Next builds this module more than once.
const g = globalThis as typeof globalThis & { __xaviourUnrecordedSpend?: Map<string, { day: string; usd: number }> };
const unrecorded = (g.__xaviourUnrecordedSpend ??= new Map());
const keyOf = (u: Who) => `${u.tenantId}|${u.userId}`;
const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);

/** What this process spent for the user today without managing to store it. */
export function unrecordedUsd(user: Who, now = Date.now()): number {
  const row = unrecorded.get(keyOf(user));
  return row && row.day === dayOf(now) ? row.usd : 0;
}

const withStore = <T>(user: Who, fn: (s: PgStateStore) => Promise<T>) => withTenantTransaction(user as never, ({ client }) => fn(new PgStateStore(client, { tenantId: user.tenantId, userId: user.userId })));
export type WriteSpend = (user: Who, rows: ModelUsageRow[]) => Promise<void>;
const writeRows: WriteSpend = (user, rows) => withStore(user, (s) => s.saveModelSpend(rows));

/**
 * Store spend rows. Never throws (the model's answer is already paid for and the caller should still use it), but a
 * failed write is not swallowed: it is an error line, and the amount stays counted in memory for both limits.
 */
export async function saveSpend(user: Who, rows: ModelUsageRow[], write: WriteSpend = writeRows, now = Date.now()): Promise<void> {
  const cost = rows.reduce((n, r) => n + (Number.isFinite(r.costUsd) && r.costUsd > 0 ? r.costUsd : 0), 0);
  try {
    await write(user, rows);
    noteSpend(cost);   // the service-wide ceiling sees it at once; the stored total catches up on its next read
  } catch (err) {
    keepUnrecorded(user, cost, now);
    // No user and no amount in the line (same rule as the other spend lines); the alarm filter keys on the text.
    console.error(`[vnext] SPEND WRITE FAILED (${err instanceof Error ? err.name : typeof err}): ${rows.length} row(s) kept in memory against today's limits`);
  }
}

/**
 * Count spend that has no stored row against this user and the service until the day turns. Also used when a whole
 * run fails after paying for model calls (ingest.ts): that may count a little twice if part of the run was stored,
 * which errs on the safe side and only for the rest of that day in this process.
 */
export function keepUnrecorded(user: Who, usd: number, now = Date.now()): void {
  if (!(Number.isFinite(usd) && usd > 0)) return;
  const k = keyOf(user), day = dayOf(now), had = unrecorded.get(k);
  if (!unrecorded.has(k) && unrecorded.size >= 5000) unrecorded.delete(unrecorded.keys().next().value as string);
  unrecorded.set(k, { day, usd: (had && had.day === day ? had.usd : 0) + usd });
  noteUnrecorded(usd, now);
}

export type SpendRefusal = "global_ceiling" | "global_unreadable" | "user_cap" | "user_unreadable";
export type SpendGate = { ok: true; spentTodayUsd: number } | { ok: false; reason: SpendRefusal };
export interface GateDeps { env?: Env; now?: number; global?: () => Promise<GlobalBudget>; spentToday?: (user: Who) => Promise<number> }

/** May a model be called for this user now? Both limits, and closed when either total cannot be read. Never throws. */
export async function spendGate(user: Who, deps: GateDeps = {}): Promise<SpendGate> {
  const env = deps.env ?? process.env, now = deps.now ?? Date.now();
  const fleet = await (deps.global ?? (() => globalBudget(env, now)))();
  if (fleet.spentUsd === null) return { ok: false, reason: "global_unreadable" };
  if (fleet.exhausted) return { ok: false, reason: "global_ceiling" };
  let spent: number;
  try { spent = await (deps.spentToday ?? ((u) => withStore(u, (s) => s.spentTodayUsd())))(user); }
  catch { return { ok: false, reason: "user_unreadable" }; }
  if (!Number.isFinite(spent)) return { ok: false, reason: "user_unreadable" };
  spent += unrecordedUsd(user, now);
  return spent >= userCapUsd(env) ? { ok: false, reason: "user_cap" } : { ok: true, spentTodayUsd: spent };
}

/**
 * The older routes' spend, stored in the same table as everything else so both limits count it. `purpose` must match
 * the table's check (lower-case letters, dots, underscores).
 */
export async function recordLegacySpend(user: Who, purpose: string, u: { modelId: string; inputTokens: number; outputTokens: number; costUsd: number; latencyMs?: number }, write: WriteSpend = writeRows): Promise<void> {
  if (!(u.inputTokens > 0 || u.outputTokens > 0 || u.costUsd > 0)) return;   // no model was reached
  await saveSpend(user, [{ modelClass: "strong", modelId: u.modelId.slice(0, 120), purpose, inputTokens: Math.max(0, Math.round(u.inputTokens)), outputTokens: Math.max(0, Math.round(u.outputTokens)), costUsd: Math.max(0, u.costUsd), latencyMs: Math.max(0, Math.round(u.latencyMs ?? 0)), outcome: "ok" }], write);
}

/** Tests: forget what was kept in memory. */
export function resetUnrecordedSpend(): void { unrecorded.clear(); }
