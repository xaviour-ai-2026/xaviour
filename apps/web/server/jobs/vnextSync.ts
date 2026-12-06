/**
 * Living Dock background sync (td78): keeps every enrolled beta mailbox current while nobody has the Dock open.
 *
 * Every ~15 minutes (+ up to 2 min jitter) the loop lists the enrolled accounts (vnext_enrolled_accounts(), SECURITY
 * DEFINER, routing ids only — 0017) and, one account at a time, runs the SAME refresh the Dock triggers
 * (server/vnext/ingest.ts refreshInBackground → runIngest → ingestOnce). No second ingest, classifier or store:
 * categories (Today, Decide, Waiting, Tidy) come out exactly as for a foreground read.
 *
 * Safety and cost:
 *   - Gmail READ only (the read transport has no write method); no sends, no labels, no Tidy, no Auto Handle;
 *   - every read and write runs under the account owner's tenant and user context; the account must still be the
 *     user's primary enrolled, un-revoked account (loadEnrollment), else it is skipped;
 *   - one run per account across tasks (the fenced ingest lease on vnext_sources) and per process (the in-flight map),
 *     so a background run never overlaps a Dock-triggered one; one tick at a time, accounts sequential;
 *   - a quiet mailbox (no message added or deleted; label changes do not count) costs one filtered GET /history and
 *     nothing else: freshness renewed, warm Dock cache kept;
 *   - new mail is read incrementally (history cursor) under the existing per-user model budget ($1/day, $0.25/run);
 *     unattended runs never re-ask older failed verdicts (Dock-triggered runs do), so retries cannot eat that budget;
 *   - Gmail 429 / rateLimitExceeded: the transport's bounded retry (5 attempts, backoff); past that the run is a
 *     transient failure, the source reads "Could not check" honestly, and the next tick retries without a login;
 *   - a connection that needs the user (reconnect) is skipped until they reconnect;
 *   - an account with no sign of its owner for 7 days (dormant, server/vnext/presence.ts) is skipped until they next open Xaviour.
 * On only when XAVIOUR_VNEXT_BACKGROUND_SYNC=on (and XAVIOUR_VNEXT_INGEST is not off). SIGTERM stops it cleanly.
 */
import type { AuthenticatedUser } from "../identity";
import { getAppPool } from "../db";
import { runOutsideRequest } from "../i18n/context";
import { backgroundSyncEnabled, refreshInBackground, type BackgroundOutcome } from "../vnext/ingest";

export const VNEXT_SYNC_INTERVAL_MS = 15 * 60_000;
const JITTER_MS = 2 * 60_000;          // spread ticks so restarts never line up on the Gmail quota
const FIRST_TICK_DELAY_MS = 90_000;    // let the task become healthy first
const MAX_ACCOUNTS_PER_TICK = 25;      // per tick; the tick after starts where this one stopped (rotation below)

export interface EnrolledAccount { tenantId: string; userId: string; googleAccountId: string }

/** Everything the loop touches, injectable so tests never reach Postgres or Gmail. */
export interface VnextSyncDeps {
  enumerate: () => Promise<EnrolledAccount[]>;
  refresh: (user: AuthenticatedUser, accountId: string) => Promise<BackgroundOutcome>;
}

/** Routing ids only; every later read is under the owner's tenant. */
export async function enumerateVnextAccounts(): Promise<EnrolledAccount[]> {
  const r = await getAppPool().query(`SELECT tenant_id, user_id, google_account_id FROM vnext_enrolled_accounts() ORDER BY tenant_id, user_id`);
  return r.rows.map((row) => ({ tenantId: String(row.tenant_id), userId: String(row.user_id), googleAccountId: String(row.google_account_id) }));
}

const REAL: VnextSyncDeps = { enumerate: enumerateVnextAccounts, refresh: (user, accountId) => refreshInBackground(user, accountId) };

/** Where the next tick starts in the enrolled list (per process; a restart begins at the top again, which is fair enough). */
export const rotation = { next: 0 };

export type TickReport = { accounts: number } & Record<BackgroundOutcome, number>;

/** One pass over the enrolled accounts, sequential: Gmail quota is per user and the process is one. Never throws per account. */
export async function tick(deps: VnextSyncDeps = REAL, stopped: () => boolean = () => false): Promise<TickReport> {
  const report: TickReport = { accounts: 0, synced: 0, unchanged: 0, fresh: 0, busy: 0, reconnect: 0, not_enrolled: 0, dormant: 0, failed: 0, off: 0 };
  // Release 112: every enrolled account gets its turn. The list is taken in a stable order and each tick starts
  // where the last one stopped, wrapping round, so an account past the 25th is no longer skipped for ever (it was:
  // the first 25 by id were read every tick and nobody else). With N accounts each is read every ceil(N / 25) ticks.
  const all = await deps.enumerate();
  const start = all.length ? rotation.next % all.length : 0;
  const accounts = [...all.slice(start), ...all.slice(0, start)].slice(0, MAX_ACCOUNTS_PER_TICK);
  report.accounts = accounts.length;
  let visited = 0;
  for (const a of accounts) {
    // SIGTERM (a deploy): finish the account in hand, start no other — its run releases its own lease, so the next task
    // is not blocked by a run killed mid-way.
    if (stopped()) break;
    visited++;
    const user: AuthenticatedUser = { tenantId: a.tenantId, userId: a.userId, sessionId: "vnext-sync" };
    try { report[await deps.refresh(user, a.googleAccountId)]++; }
    catch (err) {
      report.failed++;
      console.warn(`[vnext-sync] account skipped after error: ${err instanceof Error ? err.name : typeof err}`);
    }
  }
  rotation.next = all.length ? (start + visited) % all.length : 0;   // only accounts actually visited move the start
  return report;
}

interface LoopState { timer: ReturnType<typeof setTimeout> | null; running: boolean; stopped: boolean; ticks: number }
const g = globalThis as { __xaviourVnextSync?: LoopState };
const state: LoopState = (g.__xaviourVnextSync ??= { timer: null, running: false, stopped: false, ticks: 0 });

/** Start the loop (idempotent). Returns false when switched off or already started. */
export function startVnextSyncScheduler(deps: VnextSyncDeps = REAL, env: Record<string, string | undefined> = process.env, intervalMs = VNEXT_SYNC_INTERVAL_MS, firstDelayMs = FIRST_TICK_DELAY_MS, jitterMs = JITTER_MS): boolean {
  if (!backgroundSyncEnabled(env)) return false;
  if (state.timer || state.running) return false;
  state.stopped = false;
  const schedule = (ms: number) => {
    if (state.stopped) return;
    state.timer = setTimeout(async () => {
      state.timer = null;
      if (state.running || state.stopped) return; // never overlap a running tick
      state.running = true;
      const started = Date.now();
      try {
        const r = await runOutsideRequest(() => tick(deps, () => state.stopped));
        state.ticks++;
        if (r.accounts > 0) console.log(`[vnext-sync] tick ${state.ticks}: ${r.accounts} accounts, ${r.synced} synced, ${r.unchanged} unchanged, ${r.fresh} fresh, busy ${r.busy}, reconnect ${r.reconnect}, not enrolled ${r.not_enrolled}, dormant ${r.dormant}, failed ${r.failed}, ${Math.round((Date.now() - started) / 1000)} s`);
      } catch (err) {
        console.error(`[vnext-sync] tick failed: ${err instanceof Error ? err.name : typeof err}`);
      } finally {
        state.running = false;
        schedule(intervalMs + Math.floor(Math.random() * jitterMs));
      }
    }, ms);
    state.timer.unref?.();
  };
  schedule(firstDelayMs);
  return true;
}

/** Stop scheduling. A tick in flight finishes its current account; the lease is released by the run itself. */
export function stopVnextSyncScheduler(): void {
  state.stopped = true;
  if (state.timer) { clearTimeout(state.timer); state.timer = null; }
}

/** Test seam. */
export const vnextSyncInternals = { state, MAX_ACCOUNTS_PER_TICK };
