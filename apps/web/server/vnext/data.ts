/**
 * One user's stored vNext data, read under the application's tenancy, and the vNext system rebuilt from it, kept in
 * memory per user. Two sources: vNext durable state (the proposed 0017 schema, server/vnext/stateData.ts) when its
 * tables exist, which is nowhere today; otherwise the local shadow tables (vnext/migrations/0016_vnext_shadow.sql,
 * local database only), read-only.
 * Isolation: every read runs inside withTenantTransaction (row security on the tenant), and the Google account is the
 * session user's own (google_accounts.user_id = session user), so a second user in the same tenant never reaches
 * another user's rows. The cache is keyed by the session's (tenant, user); the account and a fingerprint of the stored
 * data decide when the system is rebuilt (after a new pull or a rewrite of the stored readings). On the shadow path,
 * decisions and corrections live in the cached system only (lost on a rebuild or restart); on durable state they are
 * journaled (server/vnext/stateData.ts). Neither reaches Gmail except an approved reply, through the engine. A rebuild
 * starts every card's version above anything handed out before, so a card shown earlier is refused as stale.
 */
import { buildStoredSystem, type StoredData } from "../../../../vnext/src/api/storedSystem.ts";
import { ShadowStore } from "../../../../vnext/src/shadow/store.ts";
import type { Sys } from "../../../../vnext/src/system.ts";
import { withTenantTransaction } from "../db";
import { loadFromState, refreshFreshness, stateFingerprint, stateTablesPresent, type DurableBinding } from "./stateData";
import type { AuthenticatedUser } from "../identity";
import { reconcileFor } from "./gate";
import { withBootProfile } from "./bootProfile";

export interface UserSystem { sys: Sys; session: { tenantId: string; userId: string }; durable?: DurableBinding }
interface Entry { accountId: string; fingerprint: string; system: UserSystem; recheckAt?: number | null }

// Survives Next's module reloads in development, like the snapshot store (server/pipeline/store.ts).
// Release 103 (review): Next builds this module twice (once for instrumentation.ts, once for the routes), so EVERY piece
// of shared state lives on this one global: the cache and locks, and the background-build and warm-up bookkeeping.
interface Shared {
  entries: Map<string, Entry>; locks: Map<string, Promise<unknown>>;
  warming: Set<string>; again: Set<string>; inBuild: Set<string>; lastActive: Map<string, number>;
  warm: { done: Promise<void> | null; bootAt: number };
}
const g = globalThis as typeof globalThis & { __xaviourVnext?: Partial<Shared> };
const shared = (g.__xaviourVnext ??= {});
shared.entries ??= new Map(); shared.locks ??= new Map(); shared.warming ??= new Set(); shared.again ??= new Set();
shared.inBuild ??= new Set(); shared.lastActive ??= new Map(); shared.warm ??= { done: null, bootAt: Date.now() };
const state = shared as Shared;
const keyOf = (user: AuthenticatedUser) => `${user.tenantId}|${user.userId}`;

/** Runs fn only after the same user's earlier call finished, so a rebuild and a decision never interleave. */
export async function withUserLock<T>(user: AuthenticatedUser, fn: () => Promise<T>): Promise<T> {
  const key = keyOf(user);
  if (!inBuild.has(key)) lastActive.set(key, Date.now());   // release 103: a request from the owner, not the background build
  const run = (state.locks.get(key) ?? Promise.resolve()).then(() => fn(), () => fn());
  const tail = run.catch(() => {});
  state.locks.set(key, tail);
  try {
    return await run;
  } finally {
    if (state.locks.get(key) === tail) state.locks.delete(key);
  }
}

/**
 * The user's system: cached while the stored data is unchanged, rebuilt from the store otherwise. Null when the user
 * has no connected account (the caller answers "not connected"). Call it inside withUserLock.
 */
export async function loadUserSystem(user: AuthenticatedUser, now: () => number = Date.now): Promise<UserSystem | null> {
  if (await stateTablesPresent(user)) return loadDurable(user, now);
  const key = keyOf(user);
  const read = await withTenantTransaction(user, async ({ client, tenantId, userId }) => {
    // The session user's own account, never one named by a request: the oldest one not revoked. Unlike the app's default
    // account choice, one that needs reconnecting is still shown (its source then reads "reconnect").
    const acc = await client.query<{ id: string; email: string | null }>(
      "SELECT id, email FROM google_accounts WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL ORDER BY created_at, id LIMIT 1",
      [tenantId, userId],
    );
    const account = acc.rows[0];
    if (!account?.email) return null;
    // A new pull adds events or moves the cursor; an offline pass may rewrite readings or evidence. Any of these changes
    // the fingerprint and forces a rebuild.
    const fp = await client.query(
      `SELECT (SELECT count(*)::int FROM vnext_events WHERE tenant_id = $1 AND google_account_id = $2) AS events,
              (SELECT max(observed_at) FROM vnext_events WHERE tenant_id = $1 AND google_account_id = $2) AS last_observed,
              (SELECT updated_at FROM vnext_source_cursors WHERE tenant_id = $1 AND google_account_id = $2) AS cursor_at,
              (SELECT count(*)::text || ':' || coalesce(sum(hashtext(i.data::text)), 0)::text FROM vnext_items i
                 JOIN vnext_events e ON e.tenant_id = i.tenant_id AND e.id = i.event_id
                WHERE i.tenant_id = $1 AND e.google_account_id = $2) AS items`,
      [tenantId, account.id],
    );
    const fingerprint = JSON.stringify(fp.rows[0]);
    const cached = state.entries.get(key);
    if (cached && cached.accountId === account.id && cached.fingerprint === fingerprint) return { cached };
    const store = new ShadowStore(client, tenantId, account.id);
    const data: StoredData = { events: await store.loadEvents(), items: await store.loadItems(), evidence: await store.loadEvidence(), cursor: await store.loadCursor() };
    return { accountId: account.id, accountEmail: account.email, fingerprint, data };
  });
  if (!read) {
    state.entries.delete(key);
    return null;
  }
  if ("cached" in read && read.cached) return read.cached.system;
  const session = { tenantId: user.tenantId, userId: user.userId };
  // Above every version this process handed out for the user, and time-based so a restart never reissues one either
  // (milliseconds x 1000 stays well inside a safe integer and leaves room for each build's own increments).
  const prior = state.entries.get(key)?.system;
  const handedOut = prior ? Math.max(0, ...prior.sys.store.all(prior.session).map((s: { version: number }) => s.version)) : 0;
  const versionFloor = Math.max(now() * 1000, handedOut + 1);
  const sys = buildStoredSystem({ session, accountId: read.accountId, accountEmail: read.accountEmail, now: new Date(now()).toISOString(), data: read.data, versionFloor, reconcile: reconcileFor(user) });
  const system = { sys, session };
  state.entries.set(key, { accountId: read.accountId, fingerprint: read.fingerprint, system });
  return system;
}

/** Test seam: forget every cached system. */
export function resetVnextCacheForTests(): void {
  state.entries.clear();
  state.locks.clear();
}

/** Drop one user's cached system: the next read rebuilds from what is stored (after a journal write failed). */
export function forgetUserSystem(user: AuthenticatedUser): void {
  state.entries.delete(keyOf(user));
}

/* ── Release 102: keep the warm system warm ──
   Root cause of "Xaviour couldn't read your brief" and of slow Done/insight answers (17 Nov logs): every journal write
   and every background sync that stored mail changed the stored fingerprint, so the next request rebuilt the whole
   system (11-12 s for ~1,000 events) while holding the user's lock; the list read then passed the page's 15 s limit. */

/** Fingerprint fields the request's own write may move without anything else having changed. */
const OWN_WRITE_FIELDS = new Set(["actions", "live"]);
/**
 * After this request's own journal write (a Done, Not relevant, Not now, an island ✕): the cached system already holds
 * the change, so it adopts the new fingerprint instead of being rebuilt, but only when nothing else moved (another
 * task's pull or decision still forces a rebuild). Call it inside withUserLock, after the write.
 */
export async function adoptOwnWrite(user: AuthenticatedUser): Promise<boolean> {
  const key = keyOf(user), cached = state.entries.get(key);
  if (!cached || cached.accountId !== "state") return false;
  const next = await stateFingerprint(user);
  if (!ownWriteOnly(cached.fingerprint, next)) return false;
  cached.fingerprint = next;
  return true;
}
/** Did only the journal (and island resolutions) move between two stored fingerprints? Pure, for tests. */
export function ownWriteOnly(before: string, after: string): boolean {
  if (before === after) return true;
  let a: Record<string, unknown>, b: Record<string, unknown>;
  try { a = JSON.parse(before); b = JSON.parse(after); } catch { return false; }
  const moved = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  return moved.every((k) => OWN_WRITE_FIELDS.has(k));
}

const warming = state.warming;
/**
 * New mail was stored (ingest.ts): build the next system OUTSIDE the user lock while the warm one keeps serving, then
 * adopt it under the lock only if nothing stored changed since the build read it (a decision meanwhile: build again,
 * at most three times; after that the next request rebuilds as before). Never throws.
 */
export function rebuildInBackground(user: AuthenticatedUser, now: () => number = Date.now, opts: { immediate?: boolean } = {}): Promise<void> {
  const key = keyOf(user);
  if (opts.immediate) hurry.add(key);   // also ends the quiet-moment wait of a build that is already queued (review of 113)
  if (warming.has(key)) { again.add(key); return Promise.resolve(); }
  if (!state.entries.get(key)) return Promise.resolve();   // nothing warm to serve meanwhile: the next request builds
  warming.add(key);
  return (async () => {
    try {
      // Release 103 (XAV-71): a rebuild still pauses this process for ~12-16 s of CPU, so it waits until the owner has
      // been quiet for a moment (the warm system keeps serving; the new mail appears once the build is adopted).
      // Release 113: a new user's first Brief is built at once (they are watching the page, which re-reads every few
      // seconds, so a quiet moment would never come; their 14 days of mail build quickly).
      await quietMoment(key, now);
      for (let i = 0; i < 3; i++) {
        again.delete(key);
        const built = await loadFromState(user, new Date(now()).toISOString(), { settleSends: false });
        if (!built) { state.entries.delete(key); return; }
        inBuild.add(key);
        const adopted = await withUserLock(user, async () => {
          if ((await stateFingerprint(user)) !== built.fingerprint || again.has(key)) return false;
          state.entries.set(key, { accountId: "state", fingerprint: built.fingerprint, system: { sys: built.sys, session: { tenantId: user.tenantId, userId: user.userId }, durable: built.durable }, recheckAt: built.recheckAt });
          return true;
        });
        inBuild.delete(key);
        if (adopted) return;
        await new Promise((ok) => setTimeout(ok, 2_000));   // a decision moved the journal meanwhile: let it settle, then build again
      }
      state.entries.delete(key);   // could not catch up: the next request rebuilds under the lock, as before
    } catch (err) {
      console.warn(`[vnext] background rebuild failed (${err instanceof Error ? err.name : typeof err})`);
      state.entries.delete(key);
    } finally { warming.delete(key); again.delete(key); inBuild.delete(key); hurry.delete(key); }
  })();
}
const again = state.again;   // more mail arrived while a build ran: that build is outdated before it is adopted
const inBuild = state.inBuild;   // the background build itself takes the lock: that is not the owner being active
const lastActive = state.lastActive;
const QUIET_MS = 10_000, QUIET_MAX_MS = 5 * 60_000;
const hurry = ((state as { hurry?: Set<string> }).hurry ??= new Set<string>());   // keys whose next build must not wait
/** Wait until the owner has made no request for QUIET_MS (at most QUIET_MAX_MS: then build anyway). */
async function quietMoment(key: string, now: () => number): Promise<void> {
  const until = now() + QUIET_MAX_MS;
  while (!hurry.has(key) && now() < until && now() - (lastActive.get(key) ?? 0) < QUIET_MS) await new Promise((ok) => setTimeout(ok, 2_000));
}

/* ── Release 103 (XAV-71): warm the pilot's system when a task starts ──
   ECS stops the old task before the new one starts (minimum healthy 0 %), so every deploy began cold and the first
   Brief read rebuilt for 16-20 s ("Xaviour couldn't read your brief"). The new task now builds the pilot's system as it
   boots, and /api/ready waits for it (at most WARM_CAP_MS after boot), so the load balancer sends traffic once it is warm. */
const WARM_CAP_MS = 45_000;
/** Build the pilot's system now (XAVIOUR_VNEXT_RECONCILE_USER "tenant:user"). Never throws; logs only counts. Like the
 *  owner's first read it may settle a send left mid-way (stateData.reconcileSends); otherwise it only reads. */
export function warmPilot(env: Record<string, string | undefined> = process.env): Promise<void> {
  if (state.warm.done) return state.warm.done;
  const pair = (env.XAVIOUR_VNEXT_RECONCILE_USER ?? "").trim(), [tenantId, userId] = pair.split(":");
  if (!tenantId || !userId) return (state.warm.done = Promise.resolve());
  const user: AuthenticatedUser = { tenantId, userId, sessionId: "boot-warm" };
  const t0 = Date.now();
  // XAV-71 (release 104): the warm-up is also the one rebuild profiled per task start (bootProfile.ts, content-free).
  state.warm.done = withUserLock(user, () => withBootProfile(() => loadUserSystem(user)))
    .then((s) => console.log(`[vnext] warmed the pilot's system in ${Date.now() - t0} ms${s ? "" : " (not connected)"}`))
    .catch((e) => console.warn(`[vnext] warm-up failed (${e instanceof Error ? e.name : typeof e})`));
  return state.warm.done;
}
/**
 * Release 112: warm the other enrolled users too, after the pilot and WITHOUT holding /api/ready for them. Each one's
 * first read after a deploy otherwise rebuilds from stored state under the page's 15 s limit. Only users who have the
 * Brief (`wanted`), one at a time with a pause between them so requests are served in between (a rebuild is seconds
 * of CPU), bounded (XAVIOUR_VNEXT_WARM_USERS, default 5, 0 = off), and it stops when the task is asked to stop.
 * Reads stored state only: no Gmail, no model. Never throws.
 */
export async function warmOthers(list: () => Promise<{ tenantId: string; userId: string }[]>, env: Record<string, string | undefined> = process.env, stopped: () => boolean = () => false, wanted: (u: { tenantId: string; userId: string }) => boolean = () => true, pauseMs = 3_000, warm: (u: AuthenticatedUser) => Promise<unknown> = (u) => withUserLock(u, () => loadUserSystem(u))): Promise<number> {
  const raw = Number(env.XAVIOUR_VNEXT_WARM_USERS ?? 5), max = Number.isInteger(raw) && raw >= 0 && raw <= 50 ? raw : 5;
  if (max === 0) return 0;
  const pilot = (env.XAVIOUR_VNEXT_RECONCILE_USER ?? "").trim();
  let warmed = 0;
  try {
    const seen = new Set<string>([pilot]);
    for (const a of await list()) {
      if (warmed >= max || stopped()) break;
      const k = `${a.tenantId}:${a.userId}`;
      if (seen.has(k) || !wanted(a)) continue;
      seen.add(k);
      if (warmed > 0 && pauseMs > 0) await new Promise((ok) => setTimeout(ok, pauseMs));
      const user: AuthenticatedUser = { tenantId: a.tenantId, userId: a.userId, sessionId: "boot-warm" };
      await warm(user).then(() => { warmed++; }).catch(() => undefined);
    }
  } catch (e) { console.warn(`[vnext] warming other users stopped (${e instanceof Error ? e.name : typeof e})`); }
  if (warmed) console.log(`[vnext] warmed ${warmed} more user system(s)`);
  return warmed;
}
/** For /api/ready: true once the warm-up finished (or never started), or once the cap after boot has passed. */
export async function warmedOrCapped(): Promise<boolean> {
  const done = state.warm.done;
  if (!done) return true;
  const left = WARM_CAP_MS - (Date.now() - state.warm.bootAt);
  if (left <= 0) return true;
  return Promise.race([done.then(() => true), new Promise<boolean>((ok) => setTimeout(() => ok(false), Math.min(left, 4_000)))]);
}

/** The durable-state source: cached while its fingerprint (any task's pull or decision) is unchanged. */
async function loadDurable(user: AuthenticatedUser, now: () => number): Promise<UserSystem | null> {
  const key = keyOf(user);
  const fingerprint = await stateFingerprint(user);
  const cached = state.entries.get(key);
  const due = !!(cached?.recheckAt && now() >= cached.recheckAt);
  // Cached while nothing stored changed and no claimed send has since become reconcilable.
  if (cached && cached.accountId === "state" && cached.fingerprint === fingerprint && !due) {
    await refreshFreshness(user, cached.system.sys); // td78: freshness is not in the fingerprint
    return cached.system;
  }
  // Release 102: while a background build is on its way (new mail arrived), the warm system keeps serving: a page read
  // or a Done never waits 11-12 s for a cold rebuild under the lock. A decision taken meanwhile is journaled as usual;
  // the build then sees the journal moved and builds again before it is adopted.
  if (cached && cached.accountId === "state" && !due && warming.has(key)) {
    await refreshFreshness(user, cached.system.sys);
    return cached.system;
  }
  const built = await loadFromState(user, new Date(now()).toISOString());
  if (!built) { state.entries.delete(key); return null; }
  const system: UserSystem = { sys: built.sys, session: { tenantId: user.tenantId, userId: user.userId }, durable: built.durable };
  state.entries.set(key, { accountId: "state", fingerprint: built.fingerprint, system, recheckAt: built.recheckAt });
  return system;
}
