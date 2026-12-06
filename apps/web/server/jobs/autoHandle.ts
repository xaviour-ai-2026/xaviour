/**
 * Auto Handle scheduler — EARLY-ACCESS trigger architecture (2026-10-06).
 *
 * "Keep my inbox tidy" used to run only inside a client-triggered sync, so nothing happened while the
 * web tab and the iPhone were closed. This loop makes the standing decision real on the server:
 * every ~30 minutes it enumerates the accounts enrolled in Auto Handle (continuousTidy = true) and, for
 * each, runs the EXISTING sync path (`getSnapshot(force)` → runSync → runContinuousTidy → pump). There
 * is no second Tidy implementation here: eligibility, jobs, the action engine, verification, audit and
 * Undo are the same code the interactive path uses.
 *
 * Safety:
 *   - enumeration goes through tidy_auto_accounts() (SECURITY DEFINER, routing ids only); every read or
 *     write after that happens under the owner's tenant via withTenantTransaction / the owner's env;
 *   - one tick at a time per process, and per account a fenced lease in sync_state.auto_handle_lease_until
 *     (claimed by one UPDATE, released only if still ours), so two tasks never sync the same account at once;
 *   - reconnect-required / revoked accounts fail closed: the helper excludes them and the vault re-check skips;
 *   - a sync already running for the user (interactive path) is left alone — the client trigger still works;
 *   - the loop never blocks start-up, never overlaps itself, stops cleanly on SIGTERM.
 * Production runs ONE ECS task today; if that ever changes, the durable lease stays the authority.
 * Disable with XAVIOUR_AUTO_HANDLE=off.
 */
import type { AuthenticatedUser } from "../identity";
import { getAppPool, withTenantTransaction } from "../db";
import { resolveDefaultAccountContext } from "../google/accountContext";
import type { GoogleAccountContext } from "../google/accountContext";
import { isSyncInFlight, syncIfChanged } from "../pipeline/store";
import { runOutsideRequest, runWithLocale } from "../i18n/context";
import { readLanguagePreference } from "../identity/preferences";
import { reconcileStaleUnknown } from "../pipeline/tidyRecovery";

// Early-access cadence (cost/latency choice, 2026-10-06): ~30 min + jitter ≈ 44–48 scheduled syncs per account
// per day at most. Routine mail does not need minute-level latency, and every tick that finds a changed
// mailbox spends a full sync (Gmail reads + one classification call); the client-triggered sync still runs
// whenever the web or iOS app is open, so an active user never waits for the scheduler.
export const AUTO_HANDLE_INTERVAL_MS = 30 * 60_000;
const JITTER_MS = 3 * 60_000;        // spread ticks so a fleet never synchronises on the Gmail budget
const LEASE_SECONDS = 10 * 60;       // longer than one sync; a dead process frees itself after this
const MAX_ACCOUNTS_PER_TICK = 25;    // early-access cap; the next tick continues
const FIRST_TICK_DELAY_MS = 60_000;  // let the task become healthy first

export interface Enrolled { tenantId: string; userId: string; googleAccountId: string }

/** Everything the loop touches, injectable so tests never reach Postgres or Gmail. */
export interface AutoHandleDeps {
  enumerate: () => Promise<Enrolled[]>;
  context: (user: AuthenticatedUser) => Promise<GoogleAccountContext | null>;
  syncInFlight: (user: AuthenticatedUser) => boolean;
  claim: (user: AuthenticatedUser, accountId: string, seconds: number) => Promise<string | null>;
  release: (user: AuthenticatedUser, accountId: string, token: string) => Promise<void>;
  /** "unchanged": the mailbox history did not move, nothing was read or classified beyond one profile call. */
  run: (user: AuthenticatedUser, ctx: GoogleAccountContext) => Promise<"synced" | "unchanged" | void>;
  reconcile: (user: AuthenticatedUser, accountId: string) => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export async function enumerateEnrolled(): Promise<Enrolled[]> {
  const r = await getAppPool().query(`SELECT tenant_id, user_id, google_account_id FROM tidy_auto_accounts()`);
  return r.rows.map((row) => ({ tenantId: String(row.tenant_id), userId: String(row.user_id), googleAccountId: String(row.google_account_id) }));
}

/** One UPDATE decides the winner: a null or expired lease can be taken, a live one cannot. Token = the new lease time. */
export async function claimAccountLease(user: AuthenticatedUser, accountId: string, seconds: number): Promise<string | null> {
  return withTenantTransaction(user, async ({ client, tenantId }) => {
    const r = await client.query(
      `UPDATE sync_state SET auto_handle_lease_until = clock_timestamp() + make_interval(secs => $3), updated_at = now()
       WHERE tenant_id=$1 AND google_account_id=$2 AND (auto_handle_lease_until IS NULL OR auto_handle_lease_until < now())
       RETURNING auto_handle_lease_until::text AS token`,
      [tenantId, accountId, seconds],
    );
    return r.rows[0] ? String(r.rows[0].token) : null;
  });
}

export async function releaseAccountLease(user: AuthenticatedUser, accountId: string, token: string): Promise<void> {
  await withTenantTransaction(user, async ({ client, tenantId }) => {
    // Text comparison on purpose: the token IS the stored value's text form, and a malformed token must be a no-op, never an error.
    await client.query(`UPDATE sync_state SET auto_handle_lease_until = NULL WHERE tenant_id=$1 AND google_account_id=$2 AND auto_handle_lease_until::text = $3`, [tenantId, accountId, token]);
  });
}

const REAL: AutoHandleDeps = {
  enumerate: enumerateEnrolled,
  context: resolveDefaultAccountContext,
  syncInFlight: isSyncInFlight,
  claim: claimAccountLease,
  release: releaseAccountLease,
  // Awaited sync (store.syncNow) so the lease covers the Gmail work, in the user's own language so the
  // rebuilt snapshot never replaces a Spanish user's copy with English.
  run: async (user, ctx) => {
    const pref = await readLanguagePreference(user).catch(() => null);
    const go = () => syncIfChanged(user, ctx);
    return pref ? runWithLocale({ language: pref.language, locale: pref.locale }, go) : go();
  },
  reconcile: reconcileStaleUnknown,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

export interface TickReport { enrolled: number; synced: number; unchanged: number; skippedBusy: number; skippedLeased: number; skippedNoContext: number; failed: number }

/** One pass over the enrolled accounts. Sequential on purpose: Gmail budgets are per user, the process is one. */
export async function tick(deps: AutoHandleDeps = REAL): Promise<TickReport> {
  const report: TickReport = { enrolled: 0, synced: 0, unchanged: 0, skippedBusy: 0, skippedLeased: 0, skippedNoContext: 0, failed: 0 };
  const enrolled = (await deps.enumerate()).slice(0, MAX_ACCOUNTS_PER_TICK);
  report.enrolled = enrolled.length;
  for (const e of enrolled) {
    const user: AuthenticatedUser = { tenantId: e.tenantId, userId: e.userId, sessionId: "auto-handle" };
    try {
      if (deps.syncInFlight(user)) { report.skippedBusy++; continue; }
      const ctx = await deps.context(user);
      // Fail closed: no usable account, or the default account is not the enrolled one.
      if (!ctx || ctx.account.id !== e.googleAccountId) { report.skippedNoContext++; continue; }
      const token = await deps.claim(user, e.googleAccountId, LEASE_SECONDS);
      if (!token) { report.skippedLeased++; continue; }
      try {
        const outcome = await deps.run(user, ctx);
        // Reconcile only after real work: an unchanged mailbox has nothing new to settle and costs nothing.
        if (outcome === "unchanged") { report.unchanged++; }
        else { await deps.reconcile(user, e.googleAccountId).catch(() => undefined); report.synced++; }
      } finally {
        await deps.release(user, e.googleAccountId, token).catch(() => undefined);
      }
    } catch (err) {
      report.failed++;
      console.warn(`[auto-handle] account skipped after error: ${err instanceof Error ? err.name : typeof err}`);
    }
  }
  return report;
}

interface LoopState { timer: ReturnType<typeof setTimeout> | null; running: boolean; stopped: boolean; ticks: number }
const g = globalThis as { __xaviourAutoHandle?: LoopState };
const state: LoopState = (g.__xaviourAutoHandle ??= { timer: null, running: false, stopped: false, ticks: 0 });

/** Start the loop (idempotent). Returns false when disabled by env or already started. */
export function startAutoHandleScheduler(deps: AutoHandleDeps = REAL, intervalMs = AUTO_HANDLE_INTERVAL_MS, firstDelayMs = FIRST_TICK_DELAY_MS): boolean {
  if (process.env.XAVIOUR_AUTO_HANDLE === "off") return false;
  if (state.timer || state.running) return false;
  state.stopped = false;
  const schedule = (ms: number) => {
    if (state.stopped) return;
    state.timer = setTimeout(async () => {
      state.timer = null;
      if (state.running || state.stopped) return; // never overlap a running tick
      state.running = true;
      try {
        const r = await runOutsideRequest(() => tick(deps));
        state.ticks++;
        if (r.enrolled > 0) console.log(`[auto-handle] tick ${state.ticks}: ${r.synced}/${r.enrolled} synced, ${r.unchanged} unchanged, busy ${r.skippedBusy}, leased ${r.skippedLeased}, no-context ${r.skippedNoContext}, failed ${r.failed}`);
      } catch (err) {
        console.error(`[auto-handle] tick failed: ${err instanceof Error ? err.name : typeof err}`);
      } finally {
        state.running = false;
        schedule(intervalMs + Math.floor(Math.random() * JITTER_MS));
      }
    }, ms);
    state.timer.unref?.();
  };
  schedule(firstDelayMs);
  return true;
}

/** Stop scheduling. A tick in flight finishes its current account and releases its lease. */
export function stopAutoHandleScheduler(): void {
  state.stopped = true;
  if (state.timer) { clearTimeout(state.timer); state.timer = null; }
}

/** Test seam. */
export const autoHandleInternals = { state, LEASE_SECONDS, MAX_ACCOUNTS_PER_TICK };
