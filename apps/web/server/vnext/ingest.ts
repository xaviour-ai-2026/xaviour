/**
 * Request-triggered vNext ingest for the real app.
 * When an enrolled user reads /api/vnext/situations and their Gmail source was last verified more than 5 minutes ago,
 * ONE bounded run (vnext/src/state/ingest.ts) is started in the background and the response says "checking".
 * td78: `refreshInBackground` is the same run for the 15-minute background sync (server/jobs/vnextSync.ts, behind
 * XAVIOUR_VNEXT_BACKGROUND_SYNC=on). It shares this module's in-flight map and the account lease, so a background run and
 * a request-triggered run never overlap. Every run (background or Dock-triggered) first asks Gmail whether any message was
 * added or deleted since the stored cursor (one filtered GET /history): when none was, freshness is renewed and nothing is
 * pulled, rebuilt or sent to the model. With news it runs in full; a background run never re-asks older failed verdicts
 * (a Dock-triggered run with news still does).
 *   - one run per account at a time, across every task: the fenced ingest lease on vnext_sources (claimIngest);
 *   - within one process, one in-flight promise per account (a burst of reads starts one run);
 *   - a failed run keeps the lease as a bounded backoff, so a broken source is retried at most once a minute, never hammered;
 *   - the token comes from the vault + token broker, exactly as the shadow CLI reads it; invalid_grant becomes
 *     "reconnect" (the adapter maps ReconnectRequiredError), never a 500;
 *   - the model is the shadow's Bedrock router under a per-user daily and per-run budget (vnext_model_spend);
 *   - after a run, this process forgets the user's cached system; the next read rebuilds from what IS stored.
 * Everything here runs as the user: tenant and user context on every statement, the user's own account only.
 */
import { randomUUID } from "node:crypto";
import { GmailAdapter, type MessageMetadata } from "../../../../vnext/src/connectors/gmailAdapter.ts";
import { HttpGmailReadTransport, type RequestLogEntry } from "../../../../vnext/src/connectors/gmailTransport.ts";
import { classifyMetadata } from "../../../../vnext/src/shadow/prefilter.ts";
import type { Reader, RunDeps } from "../../../../vnext/src/shadow/runner.ts";
import { ingestOnce, type IngestProgress, type IngestReport, type IngestStore } from "../../../../vnext/src/state/ingest.ts";
import { PgStateStore } from "../../../../vnext/src/state/pgStateStore.ts";
import { withTenantTransaction } from "../db";
import { contextFor, getBroker } from "../google/accountContext";
import { runOutsideRequest } from "../i18n/context";
import type { AuthenticatedUser } from "../identity";
import { getVault } from "../vault";
import { probedBackend } from "./bedrock";
import { forgetUserSystem, rebuildInBackground } from "./data";
import { briefConsented } from "./briefConsent";
import { briefPageFor, briefShadowFor, briefShadowOn, islandFor } from "./briefShadow";
import { globalBudget } from "./spendCeiling";
import { loadReplyTimes, scanStep, tidyOn } from "./tidyWaiting";
import { reconcileFor } from "./gate";
import { isDormant, lastActiveAt, noteOpened } from "./presence";
import { needsReconnect } from "../google/reconnect";
import { keepUnrecorded, unrecordedUsd, userCapUsd } from "./spendGuard";

export interface SyncStatus {
  /** idle: current; checking: a run is in flight (this or another task); degraded: the last read failed; reconnect: the connection needs the user. */
  state: "idle" | "checking" | "degraded" | "reconnect";
  checkedAt: string | null;
  /** Failure family code only. */
  lastError: string | null;
  /** True until the source has been read successfully once: an empty canvas then means "not read yet", never "all clear". */
  firstRead: boolean;
  /** When the run that is in flight started (this process knows exactly; another task's run is dated from its lease). */
  since: string | null;
  /** Where the in-flight run of THIS process is; null when the run is another task's or none is running. Counts only. */
  progress: IngestProgress | null;
  /** False while the 14-day backfill is still being paged in (more runs follow); null before first contact. */
  backfillComplete: boolean | null;
}

const FRESH_MS = 5 * 60_000;
const FORCE_FLOOR_MS = 60_000;   // Retry reads at most once a minute: each run spends Gmail quota and model budget
const LEASE_SECONDS = 10 * 60;   // a run holds the account this long at most; a dead task's claim frees itself
const HEARTBEAT_MS = 60_000;     // a live run renews its lease this often, so a slow run is never shadowed by a second one
const BACKOFF_SECONDS = 60;      // after a failed run: no new run before this
const OWNER = `vnext-ingest-${process.pid}-${randomUUID().slice(0, 8)}`;
/** Background sync: an account read less than this long ago (by any run) is skipped by the 15-minute tick. */
export const BACKGROUND_DUE_MS = 12 * 60_000;
/**
 * How long a successful read keeps Gmail "current" while the background sync is on: two missed 15-minute ticks plus a
 * margin, so jitter or a slow (throttled) run never shows "Could not check Gmail" for a healthy source. Off: ingestOnce's 20 min.
 */
const VERIFIED_MS_WITH_BACKGROUND = 35 * 60_000;

/** What a run ended as: a report, "unchanged" (background check, nothing new in Gmail), "leased" (another run holds the account), or null (failed). */
export type RunResult = IngestReport | "unchanged" | "leased" | null;
interface Running { promise: Promise<void>; since: string; progress: IngestProgress | null; result?: RunResult }
/** Module-global across Next's per-route module copies: one in-flight run per account in this process. */
const g = globalThis as typeof globalThis & { __xaviourVnextIngest?: { inflight: Map<string, Running> } };
const state = (g.__xaviourVnextIngest ??= { inflight: new Map() });

/** The model side of a run, or null when the model is off (every human message then stays "not understood"). */
export interface ModelSide { read: Reader; adjudicate: RunDeps["adjudicate"]; readEvidence: RunDeps["readEvidence"]; /** What this run has spent so far (for a run that fails before its spend rows are stored). */ spentRunUsd?: () => number }
export interface IngestWiring {
  env: Record<string, string | undefined>;
  tx<T>(user: AuthenticatedUser, fn: (store: PgStateStore) => Promise<T>): Promise<T>;
  /** The Gmail adapter for one of the user's own accounts (vault + broker). Throws the broker's reconnect error if it must. */
  adapter(user: AuthenticatedUser, accountId: string, email: string, log: RequestLogEntry[]): Promise<GmailAdapter>;
  model(user: AuthenticatedUser, spentTodayUsd: number): Promise<ModelSide | null>;
  now(): number;
  /** The owner's latest sign of use (server/vnext/presence.ts); absent = never treated as dormant. */
  lastActive?(user: AuthenticatedUser): Promise<number | null>;
  /** Stamp that the owner opened Xaviour (foreground reads only). */
  opened?(user: AuthenticatedUser): void;
}

const sessionOf = (u: AuthenticatedUser) => ({ tenantId: u.tenantId, userId: u.userId });
export const defaultWiring = (): IngestWiring => ({
  env: process.env,
  tx: (user, fn) => withTenantTransaction(user, ({ client }) => fn(new PgStateStore(client, sessionOf(user)))),
  adapter: async (user, accountId, email, log) => {
    const [vault, broker] = [await getVault(), await getBroker()];
    const rec = await vault.requireOwnedAccount(user, accountId);
    const ctx = contextFor(rec, broker);
    ctx.requireCapability("gmail");
    const transport = new HttpGmailReadTransport({ token: () => ctx.accessToken(), log });
    return new GmailAdapter(transport, { tenantId: user.tenantId, userId: user.userId, accountId, selfEmail: email, classify: classifyMetadata as (m: MessageMetadata) => string });
  },
  model: bedrockModel,
  now: Date.now,
  lastActive: lastActiveAt,
  opened: (user) => noteOpened(user),
});

/** Off unless the gate is on; XAVIOUR_VNEXT_INGEST=off switches the trigger off without touching the canvas. */
export const ingestEnabled = (env: Record<string, string | undefined>) => env.XAVIOUR_VNEXT_INGEST !== "off";
/** The 15-minute background sync: only when XAVIOUR_VNEXT_BACKGROUND_SYNC is exactly "on", and never while ingest is off. */
export const backgroundSyncEnabled = (env: Record<string, string | undefined>) => env.XAVIOUR_VNEXT_BACKGROUND_SYNC === "on" && ingestEnabled(env);

const keyOf = (user: AuthenticatedUser, accountId: string) => `${user.tenantId}|${user.userId}|${accountId}`;

/** Start one run for the user's primary account and register it in the in-flight map (one per account per process). */
function startRun(user: AuthenticatedUser, primary: { accountId: string; email: string }, w: IngestWiring, firstRead: boolean, background = false, explicit = false, briefFirst = 0, scan = false): Running {
  const key = keyOf(user, primary.accountId), started = w.now();
  const entry: Running = { promise: null as unknown as Promise<void>, since: new Date(started).toISOString(), progress: null };
  entry.promise = runOutsideRequest(() => runIngest(user, primary, w, (p) => { entry.progress = p; }, { background, explicit, briefFirst, scan }))
    .then((report) => {
      entry.result = report;
      if (firstRead && report && typeof report === "object" && report.outcome !== "transient_failure" && !report.reauthRequired) console.log(`[funnel] first_read_ok tenant=${user.tenantId} ms=${w.now() - started} stored=${report.events.stored} model_calls=${report.model.calls}`);
    })
    .finally(() => { if (state.inflight.get(key) === entry) state.inflight.delete(key); }); // never another run's entry
  state.inflight.set(key, entry);
  return entry;
}

/**
 * The source state for the canvas header, starting a run when the source is stale and nobody holds it. Never throws:
 * a failure here is reported as degraded, the canvas is still served from what is stored.
 * `force` (the canvas's Retry, the consent callback, enrolment) shortens freshness to one minute; it never bypasses the lease,
 * an in-flight run, or a failed run's backoff.
 */
export async function syncStatusAndMaybeRefresh(user: AuthenticatedUser, w: IngestWiring = defaultWiring(), opts: { force?: boolean } = {}): Promise<SyncStatus> {
  try {
    w.opened?.(user); // a foreground read is the owner using Xaviour: it lifts a dormant pause (presence.ts)
    const accounts = await w.tx(user, (s) => s.loadEnrollment());
    const primary = accounts[0];
    if (!primary) return { state: "idle", checkedAt: null, lastError: "not_enrolled", firstRead: true, since: null, progress: null, backfillComplete: null };
    const src = await w.tx(user, (s) => s.sourceState(primary.accountId));
    const now = w.now();
    const key = keyOf(user, primary.accountId);
    const age = src?.verifiedAt ? now - Date.parse(src.verifiedAt) : Infinity;
    const stale = age > (opts.force === true ? FORCE_FLOOR_MS : FRESH_MS);
    const leaseLive = Boolean(src?.leaseUntil && Date.parse(src.leaseUntil) > now);
    const checkedAt = src?.verifiedAt ?? null;
    const base = { checkedAt, lastError: src?.lastError ?? null, firstRead: checkedAt === null, since: null as string | null, progress: null as IngestProgress | null, backfillComplete: src?.backfillComplete ?? null };
    const running = state.inflight.get(key);
    if (running) return { ...base, state: "checking", since: running.since, progress: running.progress };
    if (stale && !leaseLive && ingestEnabled(w.env)) {
      const entry = startRun(user, primary, w, checkedAt === null, false, opts.force === true);
      return { ...base, state: "checking", since: entry.since };
    }
    if (src?.reauthRequired) return { ...base, state: "reconnect" };
    if (src?.lastError && src.verifiedUntil && Date.parse(src.verifiedUntil) <= now) return { ...base, state: "degraded" }; // also during the backoff after a failed run
    if (stale && leaseLive) return { ...base, state: "checking", since: new Date(Date.parse(src!.leaseUntil!) - LEASE_SECONDS * 1000).toISOString() }; // another task's run
    if (stale && !ingestEnabled(w.env)) return { ...base, state: "idle", lastError: "ingest_off" };
    return { ...base, state: "idle" };
  } catch (err) {
    console.warn(`[vnext] sync status unavailable: ${err instanceof Error ? err.name : typeof err}`);
    return { state: "degraded", checkedAt: null, lastError: "status_unavailable", firstRead: true, since: null, progress: null, backfillComplete: null };
  }
}

/**
 * Start the first read as soon as a mailbox is connected or enrolled, instead of waiting for the first canvas read.
 * Fire-and-forget from a redirecting route: never throws, never delays the redirect by more than two queries.
 */
export async function kickIngest(user: AuthenticatedUser, w: IngestWiring = defaultWiring()): Promise<void> {
  await syncStatusAndMaybeRefresh(user, w, { force: true }).catch(() => undefined);
}

/** What one background refresh did, for the scheduler's tick line (counts only). */
export type BackgroundOutcome = "synced" | "unchanged" | "fresh" | "busy" | "reconnect" | "not_enrolled" | "dormant" | "failed" | "off";

/**
 * One background refresh for one enrolled account (the 15-minute sync), awaited so the scheduler runs accounts one at a
 * time. Skips, without touching Gmail: an account that is not this user's primary enrolled account any more, a run
 * already in flight here or under another task's lease (or a failed run's backoff), a connection that needs the user,
 * a source read successfully less than BACKGROUND_DUE_MS ago, and (27 Nov 2026) a dormant account: no sign of the owner for
 * DORMANT_DAYS (presence.ts). A previous failure is always retried (no login needed).
 */
export async function refreshInBackground(user: AuthenticatedUser, accountId: string, w: IngestWiring = defaultWiring()): Promise<BackgroundOutcome> {
  if (!ingestEnabled(w.env)) return "off";
  const primary = (await w.tx(user, (s) => s.loadEnrollment()))[0];
  if (!primary || primary.accountId !== accountId) return "not_enrolled";
  // Dormant: skip until the owner next opens Xaviour. A failed lookup is "not dormant", so an outage never pauses anyone.
  if (w.lastActive && isDormant(await w.lastActive(user).catch(() => null), w.now())) return "dormant";
  const src = await w.tx(user, (s) => s.sourceState(accountId));
  const now = w.now();
  if (src?.reauthRequired) return "reconnect";
  if (src?.leaseUntil && Date.parse(src.leaseUntil) > now) return "busy";
  // Release 113: a Brief user whose older cards still wait for a reading is never "fresh". Their own open page keeps
  // the source verified (each list read may start a quick check), which used to make every tick skip them, so the
  // paced batches never ran while they watched (review of 113). Only background runs read those batches.
  const pending = briefPageFor(user, w.env) && catchUpOf().get(keyOf(user, accountId)) !== false;
  if (!pending && src?.verifiedAt && !src.lastError && now - Date.parse(src.verifiedAt) < BACKGROUND_DUE_MS) return "fresh";
  // Checked AFTER the last await and immediately before startRun (no await between): a Dock read that started a run while
  // we were reading the source state is seen here. The lease owner is per process, so the lease alone cannot tell them apart.
  if (state.inflight.has(keyOf(user, accountId))) return "busy";
  const entry = startRun(user, primary, w, !src?.verifiedAt, true);
  await entry.promise;
  const r = entry.result;
  if (r === "unchanged") return "unchanged";
  if (r === "leased") return "busy";
  if (r && r.reauthRequired) return "reconnect";
  return r && r.outcome !== "transient_failure" ? "synced" : "failed";
}

/**
 * Content-free diagnostics for a failed run: the stage it reached, the error's name and any code/status/kind/reason, and
 * its message with quoted spans, addresses and long ids removed (≤ 80 chars). Never a subject, body or token. Replaces the bare
 * "ingest failed: Error" that hid the cause of the 3 Nov 2026 failures.
 */
export function failureDetail(err: unknown, stage: string): string {
  const e = (err ?? {}) as Record<string, unknown>;
  const parts = [`stage=${stage}`, `name=${typeof e.name === "string" ? e.name : typeof err}`];
  for (const k of ["code", "status", "kind", "reason"]) {
    const v = e[k];
    if (typeof v === "string" || typeof v === "number") parts.push(`${k}=${String(v).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40)}`);
  }
  if (typeof e.message === "string") {
    // Quoted spans go first: parsers and drivers quote the input they choke on (a JSON body, a row value).
    const msg = e.message.replace(/"[^"]*"|'[^']*'|`[^`]*`/g, "…").replace(/\S+@\S+/g, "<addr>").replace(/[A-Za-z0-9_.-]{24,}/g, "<id>").replace(/[^A-Za-z0-9 <>_:().,'/-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
    if (msg) parts.push(`msg="${msg}"`);
  }
  return parts.join(" ");
}

/**
 * Unjudged-notice backlog (12 Nov 2026). The quiet check below ends a run before the step that re-asks the model about
 * notices left without a verdict, so after a model outage "could not read" cards were retried only when new mail came.
 * While the last full run still left some unjudged AND settled at least one, a Dock-triggered run skips the quiet check
 * and retries the next few. It stops by itself: nothing left, a run that settled nothing (the model is still failing),
 * a failed run. Never for background runs.
 * After a restart the flag is gone and nothing knows whether a backlog exists. So the first EXPLICIT sync of a process
 * for a user ("check now" / Retry, POST /api/vnext/sync) also goes in full, once: that run rebuilds from the stored
 * state, retries what is eligible (same batch size, same budget) and records the result here. Whatever it finds, the
 * question is then answered for this process: no backlog or a model that settled nothing means the shortcut again.
 */
/** Per user and account: how many were left unjudged after the last run, while the backlog is draining. */
const backlogOf = (): Map<string, number> => ((state as { backlog?: Map<string, number> }).backlog ??= new Map());
// Brief catch-up (owner-approved plan, item C): whether the last background run filled its whole backfill batch, i.e.
// older cards are still waiting for a Brief reading. While true (or unknown after a restart), a quiet background run
// goes on to read them instead of stopping at the quiet check; the daily model budget still bounds the spend.
const catchUpOf = (): Map<string, boolean> => ((state as { catchUp?: Map<string, boolean> }).catchUp ??= new Map());
const BACKFILL_PER_RUN = 25;
/** Release 112: the user just agreed to the Brief's reading. Forget "nothing left to read" for their accounts, so
 *  the next background run starts on their cards instead of waiting for new mail to arrive. */
export function resumeBriefCatchUp(user: { tenantId: string; userId: string }): void {
  const prefix = `${user.tenantId}|${user.userId}|`;
  for (const k of [...catchUpOf().keys()]) if (k.startsWith(prefix)) catchUpOf().delete(k);
}
/**
 * Release 113: the user just agreed. Read their newest cards NOW instead of at a background run 12-15 minutes later:
 * a small batch first (so the first sentences appear in about half a minute), then the rest of the first 25, four
 * readings at a time, each batch saved and built into the page as it ends. The last batch also starts the one-time
 * header scan. If a run is already going (the one started at sign-in), this waits for it and then starts: it never
 * runs beside another run, and the lease still decides between tasks. Returns once the first batch is started or
 * queued; never throws. The 15-minute background sync carries on with whatever is left, 25 per run.
 */
const FIRST_STEPS = [8, 17], FIRST_AT_ONCE = 4;
const firstOf = (): Set<string> => ((state as { briefFirst?: Set<string> }).briefFirst ??= new Set());
export async function startBriefFirst(user: AuthenticatedUser, w: IngestWiring = defaultWiring(), steps: readonly number[] = FIRST_STEPS): Promise<void> {
  let held: string | null = null;
  try {
    if (!ingestEnabled(w.env) || !steps.length) return;
    const primary = (await w.tx(user, (s) => s.loadEnrollment()))[0];
    if (!primary) return;
    const key = keyOf(user, primary.accountId);
    // One chain per account at a time: agreeing twice (or a second tab) starts nothing more (review of 113).
    if (firstOf().has(key)) return;
    firstOf().add(key); held = key;
    const end = (): void => { firstOf().delete(key); };
    const go = (left: readonly number[], waited: number): void => {
      const running = state.inflight.get(key);
      // A run that failed keeps its backoff: this does not start on top of it (the background sync retries later).
      if (running) { if (waited < 5) void running.promise.catch(() => undefined).then(() => (running.result === null ? end() : go(left, waited + 1))); else end(); return; }
      const want = left[0]!, entry = startRun(user, primary, w, false, false, true, want, left.length === 1);
      // The next batch follows only when most of this one was read: a paused day, a failure, a withdrawal or simply
      // nothing more to read ends it here (one refused reading does not).
      void entry.promise.catch(() => undefined).then(() => { const r = entry.result; if (left.length > 1 && r && typeof r === "object" && (r.brief?.backfilled ?? 0) >= Math.ceil(want / 2)) go(left.slice(1), 0); else end(); });
    };
    go(steps, 0);
  } catch (err) { if (held) firstOf().delete(held); console.warn(`[vnext] first Brief could not start (${err instanceof Error ? err.name : typeof err})`); }
}
const knownOf = (): Set<string> => ((state as { backlogKnown?: Set<string> }).backlogKnown ??= new Set());
export function noteVerdictBacklog(user: AuthenticatedUser, accountId: string, verdicts: { pending: number; settled: number } | null): void {
  const key = keyOf(user, accountId);
  knownOf().add(key);
  // Draining = some left, some settled, and fewer left than after the run before. A count that does not shrink (the
  // model keeps failing, or an answer that cannot be stored is given again each run) ends the retries.
  const before = backlogOf().get(key);
  if (verdicts && verdicts.pending > 0 && verdicts.settled > 0 && (before === undefined || verdicts.pending < before)) backlogOf().set(key, verdicts.pending); else backlogOf().delete(key);
}
/** Test seam: what a process restart does to the backlog memory. */
export function coldStartForTests(): void { backlogOf().clear(); knownOf().clear(); }

/** Test seam: wait for the in-flight runs of this process. */
export async function awaitInflightForTests(): Promise<void> { await Promise.all([...state.inflight.values()].map((r) => r.promise)); }

/**
 * One run for one account, under the lease. Content-free logging only. Any failure fails closed: freshness ends now,
 * the lease is kept as a backoff, and the user's cached system is dropped so the canvas shows the stored truth.
 */
export async function runIngest(user: AuthenticatedUser, account: { accountId: string; email: string }, w: IngestWiring, onProgress?: (p: IngestProgress) => void, opts: { background?: boolean; explicit?: boolean; briefFirst?: number; scan?: boolean } = {}): Promise<RunResult> {
  const claimed = await w.tx(user, (s) => s.claimIngest(account.accountId, OWNER, LEASE_SECONDS));
  if (!claimed) return opts.background ? "leased" : null;
  let ok = false, unchanged = false;
  let stage = "connect";
  let runSpentUsd = () => 0;   // what this run paid for model calls; kept against the limits if the run fails (catch below)
  const background = opts.background === true, first = Math.max(0, Math.floor(opts.briefFirst ?? 0));
  const verifiedMs = backgroundSyncEnabled(w.env) ? VERIFIED_MS_WITH_BACKGROUND : undefined;
  // Heartbeat: the same owner re-claims, which only extends `lease_until`; a run that dies stops renewing and frees itself.
  const heartbeat = setInterval(() => { w.tx(user, (s) => s.claimIngest(account.accountId, OWNER, LEASE_SECONDS)).catch(() => undefined); }, HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    const log: RequestLogEntry[] = [];
    let adapter: GmailAdapter;
    try { adapter = await w.adapter(user, account.accountId, account.email, log); }
    catch (err) {
      // No usable connection: a reconnect requirement, a missing scope, or an account that is no longer the user's.
      const reauth = needsReconnect(err);
      await w.tx(user, (s) => s.recordSourceFailure(account.accountId, reauth ? "reauth_required" : "no_connection", reauth));
      console.warn(`[vnext] ingest: no connection (${reauth ? "reconnect required" : failureDetail(err, stage)})`);
      return null;
    }
    // Quiet check, for every run (background AND Dock-triggered): no message added or deleted since the stored cursor →
    // renew freshness and stop (one GET, no rebuild, no model, warm Dock kept). Only for a healthy, fully backfilled source;
    // anything else (or any error here) runs in full. Before this, an open Dock re-read Gmail every 5 min in full and the
    // rebuild that followed (~3.5 s) tripped the p95 "slow" alarm (4 Nov 2026).
    // ... except while a backlog of unjudged notices is draining (noteVerdictBacklog): that Dock-triggered run goes in full.
    const key = keyOf(user, account.accountId);
    // Release 113: a first-Brief run (startBriefFirst) is there to read cards, not to look for new mail: it never stops here.
    if (!first && (background || !(backlogOf().has(key) || (opts.explicit === true && !knownOf().has(key))))) {
      stage = "check";
      const src = await w.tx(user, (s) => s.sourceState(account.accountId));
      if (src?.historyId && src.backfillComplete && !src.reauthRequired && !src.lastError) {
        const cursor = src.historyId;
        const changed = await adapter.mailChangedSince(cursor).catch(() => true);
        // A quiet mailbox still lets the Brief catch up on unread cards (pilot owner with the page on).
        const catchUp = background && briefPageFor(user, w.env) && catchUpOf().get(key) !== false;
        if (!changed && !catchUp) {
          const at = w.now();
          if (await w.tx(user, (s) => s.renewIfUnchanged(account.accountId, cursor, new Date(at).toISOString(), new Date(at + (verifiedMs ?? 20 * 60_000)).toISOString()))) {
            ok = unchanged = true;
            return "unchanged";
          }
        }
      }
    }
    stage = "budget";
    const spent = (await w.tx(user, (s) => s.spentTodayUsd())) + unrecordedUsd(user);   // + spend whose row could not be stored
    // Release 112: the service-wide ceiling beside this user's own cap. At the ceiling no model is called (rules-only
    // sorting carries on); close to it, background backfills pause first, so new mail can still be read.
    const fleet = await globalBudget(w.env);
    if (fleet.exhausted) console.log(fleet.spentUsd === null ? "[vnext] global spend total unreadable: this run reads with rules only" : "[vnext] global model ceiling reached: this run reads with rules only");
    const model = fleet.exhausted ? null : await w.model(user, spent);
    let briefRunUsd = 0;
    runSpentUsd = () => briefRunUsd + (model?.spentRunUsd?.() ?? 0);
    // The Brief's reading goes to Anthropic's API: only for a user who agreed to that (briefConsent.ts).
    // No readable total closes the ceiling for everyone (fleet.exhausted is true then, spendCeiling.ts).
    const shadow = briefShadowOn(user, w.env) && !fleet.exhausted && (fleet.spentUsd !== null || reconcileFor(user, w.env));
    const mayReadBrief = shadow && (await briefConsented(user, w.env));
    // Release 113: the first batch right after the user agreed is not an unattended backfill, so the 60 % pause does
    // not hold it back; the agreement, the user's own cap, the ceiling itself and a readable total all still do.
    const backfill = !(mayReadBrief && briefPageFor(user, w.env)) ? 0 : first > 0 ? first : background && !fleet.nearly ? BACKFILL_PER_RUN : 0;
    stage = "load"; // the rebuild from stored state; onProgress moves it to pulling / reading / evidence / saving
    const report = await ingestOnce({
      account, tx: (fn) => w.tx(user, (s) => fn(s as IngestStore)), adapter, requestLog: log,
      read: model?.read ?? (async () => ({ out: { failed: "budget_exceeded" } })),
      adjudicate: model?.adjudicate, readEvidence: model?.readEvidence,
      // Asked again before every message: a withdrawn agreement or a ceiling reached mid-run stops the reading there.
      readBrief: mayReadBrief ? await briefShadowFor(user, spent, w.env, async () => (await briefConsented(user, w.env)) && !(await globalBudget(w.env)).exhausted, (usd) => { briefRunUsd += usd; }) : undefined,
      // Phase 6: background runs fill in the Brief reading of open cards (pilot owner with the page on).
      briefBackfill: backfill,
      ...(first > 0 ? { briefBackfillOrder: "newest" as const, briefBackfillAtOnce: FIRST_AT_ONCE } : {}),
      now: () => new Date(w.now()).toISOString(),
      reconcile: reconcileFor(user),
      island: islandFor(user, w.env),
      replyTimes: await loadReplyTimes(user).catch(() => undefined),
      onProgress: (p) => { stage = p.stage; onProgress?.(p); },
      ...(verifiedMs ? { leaseMs: verifiedMs } : {}),
      // Background: new mail only. Older notices whose verdict call failed are re-asked on Dock-triggered runs (as before
      // td78), never 96 times a day unattended, so retries cannot use up the daily budget new mail needs.
      ...(background ? { skipRetriesWhenQuiet: true, maxReadjudications: 0 } : {}),
      // Recovery 2026-11-05: who the user wrote to before the 14-day window, for ambiguous senders only (≤10 per run,
      // cached in vnext_sent_lookups; inert until migration 0022 is applied). XAVIOUR_VNEXT_SENT_LOOKUP=off switches it off.
      ...(w.env.XAVIOUR_VNEXT_SENT_LOOKUP === "off" ? {} : { sentLookup: (address: string) => adapter.sentToAddress(address) }),
    });
    ok = report.outcome !== "transient_failure" && !report.reauthRequired;
    noteVerdictBacklog(user, account.accountId, ok ? report.verdicts : null);
    console.log(`[vnext] ingest${background ? " (background)" : ""} ${report.outcome}${report.reauthRequired ? " (reconnect required)" : ""}: ${report.events.stored} stored, ${report.events.deleted} deleted, ${report.readings.ok} read, ${report.readings.notUnderstood + report.readings.refusedByBudget + report.readings.failed} not understood, ${report.evidence.read} evidence bodies, ${report.model.calls} model calls, ${report.sentLookups.checked} sent lookups (${report.sentLookups.failed} failed), ${report.requests} GET`);
    if (report.waiting) console.log(`[vnext] waiting shadow: ${report.waiting.waiting} waiting, ${report.waiting.withUsual} with a usual reply time, ${report.waiting.overdue} silent longer than usual, ${report.waiting.overdueWithoutUsual} past three days without a usual`);
    // Brief phase 5 (pilot owner, Tidy on): one page of the one-time 12-month header scan per run.
    // Background runs only, so opening the Dock never waits on it.
    if ((background || opts.scan === true) && tidyOn(user, w.env)) { try { const sc = await scanStep(user, account); if (sc.threads) console.log(`[vnext] header scan: ${sc.threads} threads${sc.done ? ", finished" : ""}`); } catch (e) { const g = e as { name?: string; status?: unknown; reason?: unknown }; console.warn(`[vnext] header scan step failed (${g.name}${typeof g.status === "number" ? ` ${g.status}` : ""}${typeof g.reason === "string" ? ` ${g.reason.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40)}` : ""})`); } }   // XAV-85: Gmail's status and reason code (no content), to name the cause
    // Brief shadow, pilot owner only: counts, so the weekly rate of "needs you" and "Check this" can be read from the logs.
    // Only a run that really tried to backfill may answer "nothing left": a run without consent, or paused by the
    // spend ceiling, says nothing about what is still unread (it used to latch catch-up off for good: review of 112).
    if (background && backfill > 0) catchUpOf().set(key, (report.brief?.backfilled ?? 0) >= BACKFILL_PER_RUN);
    if (report.brief) console.log(`[vnext] brief shadow: ${report.brief.read} read (${report.brief.backfilled} backfilled), ${report.brief.needsOwner} needs owner, ${report.brief.check} check this, ${report.brief.failed} failed${report.brief.failedWhy ? ` (first: ${report.brief.failedWhy})` : ""}; after memory rules: ${report.brief.afterMemory.needsOwner} needs owner, ${report.brief.afterMemory.check} check this, ${report.brief.afterMemory.moved} moved, ${report.brief.afterMemory.heldByFloor} held by the floor`);
    // Phase 3, measured only. "would close silently while the engine keeps it open" is the false-closure risk to watch.
    if (report.brief?.closure.compared || report.brief?.deadline.fallbackAhead || report.brief?.deadline.fallbackPast) { const c = report.brief.closure, d = report.brief.deadline; console.log(`[vnext] brief closure shadow: ${c.compared} compared, ${c.agree} agree, ${c.briefClosesEngineOpen} would close silently while the engine keeps it open, ${c.briefClosesEngineAsks} would close silently where the engine asks, ${c.briefAsksEngineOpen} would ask where the engine keeps it open, ${c.engineClosesBriefNot} the engine closes and the reading does not, ${c.engineAsksBriefOpen} the engine asks and the reading does not, ${c.referenceUnmatched} reference unmatched; deadline fallback: ${d.fallbackAhead} ahead, ${d.fallbackPast} past, ${d.engineHasDeadline} engine already has one`); }
    return report;
  } catch (err) {
    console.error(`[vnext] ingest failed${background ? " (background)" : ""}: ${failureDetail(err, stage)}`); // prefix matched by the ingest-failed alarm's metric filter
    await w.tx(user, (s) => s.recordSourceFailure(account.accountId, "ingest_failed")).catch(() => {});
    // The run's spend rows are written inside the run: if it failed, what it already paid for would vanish from both limits.
    const paid = runSpentUsd();
    if (paid > 0) { keepUnrecorded(user, paid); console.error("[vnext] SPEND WRITE FAILED (ingest run failed): its model spend is kept in memory against today's limits"); }
    noteVerdictBacklog(user, account.accountId, null);
    return null;
  } finally {
    clearInterval(heartbeat);
    await w.tx(user, (s) => s.releaseIngest(account.accountId, OWNER, ok ? 0 : BACKOFF_SECONDS)).catch(() => {});
    // Nothing stored changed on an "unchanged" check: keep the warm Dock (its freshness is re-read on every load, data.ts).
    // Release 102: new mail no longer throws the warm system away (the next read then rebuilt for 11-12 s under the
    // lock); the next system is built in the background and adopted when ready. A failed run still forgets it.
    if (!unchanged) { if (ok) void rebuildInBackground(user, Date.now, { immediate: first > 0 }); else forgetUserSystem(user); }
  }
}

/** The shadow's model router over the app's Bedrock backend (probe once per process), under this user's daily budget. */
async function bedrockModel(_user: AuthenticatedUser, spentTodayUsd: number): Promise<ModelSide | null> {
  if (process.env.XAVIOUR_VNEXT_MODEL === "off") return null;
  const backend = await probedBackend();
  if (!backend) return null;
  const { ModelBudget, extractWithModel, adjudicateNotice } = await import("../../../../vnext/src/shadow/modelRouter.ts");
  const { readEvidenceWithModel } = await import("../../../../vnext/src/shadow/evidenceModel.ts");
  const budget = new ModelBudget({ dailyCapUsd: userCapUsd(), spentTodayUsd, runCapUsd: Number(process.env.XAVIOUR_VNEXT_MODEL_RUN_USD ?? 0.25) });
  return {
    read: (text, tokens) => extractWithModel(backend, budget, text, tokens),
    adjudicate: (subject, org) => adjudicateNotice(backend, budget, subject, org),
    readEvidence: (subject, text, selfToken) => readEvidenceWithModel(backend, budget, subject, text, selfToken),
    spentRunUsd: () => budget.snapshot().spentRunUsd,
  };
}
