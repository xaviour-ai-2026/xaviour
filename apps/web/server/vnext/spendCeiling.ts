/**
 * Release 112: a ceiling on the whole service's model spend per day, beside each user's own daily cap.
 *   XAVIOUR_VNEXT_MODEL_GLOBAL_DAILY_USD   the ceiling in US dollars (default 25; a value that is not a positive
 *                                           number falls back to the default, never to "no ceiling")
 * Today's total comes from the database function vnext_model_spend_today() (migration 0029), which returns one number
 * and exposes no user. It is read at most once a minute per process; what this process spends in between is added on
 * top as it happens (noteSpend), so a burst inside that minute cannot run far past the ceiling.
 * Two thresholds:
 *   nearly     60 % of the ceiling: background backfills pause, so the rest of the day's budget is kept for what
 *              people are doing now (reading newly arrived mail, Ask, drafts). Backfill is what would otherwise
 *              carry the total to the ceiling and stop everything for everyone (review of 112).
 *   exhausted  the ceiling itself: no model is called until the day turns; rules-only sorting carries on
 * If the total cannot be read (the function is not there yet, the database is away) the ceiling is CLOSED: exhausted
 * is true, so no model is called for anyone until a read succeeds (retried at most once a minute). Rules-only sorting
 * carries on. spentUsd stays null so callers can tell "unreadable" from "really spent".
 */
import { getAppPool } from "../db";

type Env = Record<string, string | undefined>;
export const DEFAULT_GLOBAL_DAILY_USD = 25;
const NEARLY = 0.6, CACHE_MS = 60_000;

export function globalCapUsd(env: Env = process.env): number {
  const n = Number(env.XAVIOUR_VNEXT_MODEL_GLOBAL_DAILY_USD);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_GLOBAL_DAILY_USD;
}

export interface GlobalBudget { capUsd: number; spentUsd: number | null; nearly: boolean; exhausted: boolean }
/** Pure: the two thresholds from a cap and a total (null = the total could not be read). */
export function budgetOf(capUsd: number, spentUsd: number | null): GlobalBudget {
  // Fail closed (6 Dec 2026): without a readable total there is no ceiling to hold, so nothing may spend. Before this
  // only the Brief reading stopped; Bedrock sorting, Ask and insights carried on unmetered while the total was away.
  if (spentUsd === null) return { capUsd, spentUsd, nearly: true, exhausted: true };
  return { capUsd, spentUsd, nearly: spentUsd >= capUsd * NEARLY, exhausted: spentUsd >= capUsd };
}

const g = globalThis as typeof globalThis & { __xaviourGlobalSpend?: { at: number; day: string; usd: number | null; extra: number; warned: boolean; said?: boolean; lost?: { day: string; usd: number } } };
const state = (g.__xaviourGlobalSpend ??= { at: 0, day: "", usd: null, extra: 0, warned: false });
const today = (now: number) => new Date(now).toISOString().slice(0, 10);

export type ReadTotal = () => Promise<number>;
const readTotal: ReadTotal = async () => Number((await getAppPool().query("SELECT vnext_model_spend_today() AS usd")).rows[0]?.usd ?? 0);

/** The service's budget for today. Never throws. */
export async function globalBudget(env: Env = process.env, now = Date.now(), read: ReadTotal = readTotal): Promise<GlobalBudget> {
  if (state.day !== today(now) || now - state.at > CACHE_MS) {
    try {
      state.usd = await read(); state.extra = 0; state.warned = false;
      // Once per process: proof in the log that the ceiling has a real total to work with (no amount of any user).
      if (!state.said) { state.said = true; console.log(`[vnext] global spend total readable: ${state.usd.toFixed(2)} of ${globalCapUsd(env)} USD today`); }
    }
    catch (e) { state.usd = null; if (!state.warned) { state.warned = true; console.error(`[vnext] global spend could not be read (${e instanceof Error ? e.name : typeof e}): model calls pause until it can`); } }
    state.at = now; state.day = today(now);
  }
  return budgetOf(globalCapUsd(env), state.usd === null ? null : state.usd + state.extra + lostToday(now));
}
/** Spend this process just made, counted at once (the stored total catches up on the next read). */
export function noteSpend(usd: number): void { if (Number.isFinite(usd) && usd > 0) state.extra += usd; }
/**
 * Spend that could NOT be stored (spendGuard.ts). The stored total will never contain it, so unlike `extra` it is not
 * forgotten at the next read: it stays on top of the total until the day turns (or the process restarts).
 */
export function noteUnrecorded(usd: number, now = Date.now()): void {
  if (!(Number.isFinite(usd) && usd > 0)) return;
  state.lost = { day: today(now), usd: lostToday(now) + usd };
}
function lostToday(now: number): number { return state.lost && state.lost.day === today(now) ? state.lost.usd : 0; }
/** Tests: forget the cached total. */
export function resetGlobalSpend(): void { state.at = 0; state.day = ""; state.usd = null; state.extra = 0; state.warned = false; state.lost = undefined; }
