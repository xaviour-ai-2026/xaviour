/**
 * Release 113: where a new user's first Brief stands, so the page can say it calmly and say once when it is finished.
 *
 * Stored in users.preferences.briefOnboarding as three dates (no email content, no migration):
 *   startedAt  the user agreed and the first reading was started;
 *   doneAt     nothing was left to read (decided on a list read, see phaseOf);
 *   seenAt     the user saw the "finished" notice, so it is never shown again.
 * A user without startedAt (the pilot, anyone who agreed before this release) has no onboarding and sees nothing new.
 * What is still to read is NOT stored: it is counted from the user's own cards on each read, so a restart, a paused
 * day (spend cap) or a failed reading can never announce "finished" early.
 */
import { withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "../identity";
import { backfillCandidates } from "../../../../vnext/src/brief/backfill.ts";
import type { Sys } from "../../../../vnext/src/system.ts";

export interface Onboarding { startedAt?: string; doneAt?: string; seenAt?: string }
export interface OnboardingStore { read(user: AuthenticatedUser): Promise<unknown>; merge(user: AuthenticatedUser, value: Onboarding | null): Promise<void> }
const pg: OnboardingStore = {
  read: (user) => withTenantTransaction(user, async ({ client, userId }) => (await client.query<{ n: unknown }>("SELECT preferences -> 'briefOnboarding' AS n FROM users WHERE id = $1", [userId])).rows[0]?.n ?? null),
  merge: (user, value) => withTenantTransaction(user, async ({ client, userId }) => {
    if (value) await client.query("UPDATE users SET preferences = preferences || $2::jsonb, updated_at = now() WHERE id = $1", [userId, JSON.stringify({ briefOnboarding: value })]);
    else await client.query("UPDATE users SET preferences = preferences - 'briefOnboarding', updated_at = now() WHERE id = $1", [userId]);
  }),
};

const isDate = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));
/** Pure: the stored value, with anything off-shape dropped. */
export function onboardingIn(raw: unknown): Onboarding {
  if (!raw || typeof raw !== "object") return {};
  const p = raw as Record<string, unknown>, out: Onboarding = {};
  if (isDate(p.startedAt)) out.startedAt = p.startedAt;
  if (out.startedAt && isDate(p.doneAt)) out.doneAt = p.doneAt;
  if (out.doneAt && isDate(p.seenAt)) out.seenAt = p.seenAt;
  return out;
}

const CACHE_MS = 60_000;
const g = globalThis as typeof globalThis & { __xaviourOnboarding?: Map<string, { at: number; value: Onboarding }> };
const cache = (g.__xaviourOnboarding ??= new Map());
const keyOf = (u: { tenantId: string; userId: string }) => `${u.tenantId}|${u.userId}`;

/** The user's onboarding dates. A database outage reads as "none" (the page simply shows nothing extra); never throws.
 *  A finished and seen onboarding never changes again, so it is remembered for the life of the process. */
export async function onboardingOf(user: AuthenticatedUser, store: OnboardingStore = pg, now = Date.now()): Promise<Onboarding> {
  const hit = cache.get(keyOf(user));
  if (hit && (hit.value.seenAt || now - hit.at < CACHE_MS)) return hit.value;
  let value: Onboarding = {};
  try { value = onboardingIn(await store.read(user)); } catch { return hit?.value ?? {}; }
  cache.set(keyOf(user), { at: now, value });
  return value;
}

/** Record one step. `null` forgets the onboarding (the agreement was withdrawn: agreeing again starts afresh). */
export async function setOnboarding(user: AuthenticatedUser, value: Onboarding | null, store: OnboardingStore = pg, now = Date.now()): Promise<void> {
  await store.merge(user, value);
  cache.set(keyOf(user), { at: now, value: value ?? {} });
}

export interface OnboardingView { phase: "first" | "rest" | "done"; read: number; queued: number }
/**
 * Pure: what the page should say.
 *   none   no onboarding, or the finished notice was already seen;
 *   first  nothing is read yet (the first batch is under way);
 *   rest   some cards are read, more are queued for the paced background batches;
 *   done   nothing is left AND the mailbox's own first read is complete AND no run is going: say so once.
 * `finished` is true when this call is the one that found it done (the caller stores doneAt).
 */
export function phaseOf(o: Onboarding, c: { read: number; queued: number; backfillComplete: boolean; running: boolean }): { view: OnboardingView | null; finished: boolean } {
  if (!o.startedAt || o.seenAt) return { view: null, finished: false };
  if (o.doneAt) return { view: { phase: "done", read: c.read, queued: 0 }, finished: false };
  if (c.queued === 0 && c.backfillComplete && !c.running) return { view: { phase: "done", read: c.read, queued: 0 }, finished: true };
  return { view: { phase: c.read === 0 ? "first" : "rest", read: c.read, queued: c.queued }, finished: false };
}
/**
 * For the list read: the page's onboarding line, or nothing. Counts what is still to read from the user's own cards
 * (the same rule the background batches use), and stores "finished" the first time nothing is left. Never throws.
 */
export async function onboardingHeader(user: AuthenticatedUser, sys: Sys, sync: { state: string; backfillComplete: boolean | null }, nowMs: number, store: OnboardingStore = pg): Promise<{ onboarding?: OnboardingView }> {
  try {
    const o = await onboardingOf(user, store, nowMs);
    if (!o.startedAt || o.seenAt) return {};
    const queued = o.doneAt ? 0 : backfillCandidates(sys, new Set(), nowMs, Number.MAX_SAFE_INTEGER).length;
    const { view, finished } = phaseOf(o, { read: sys.brief?.size ?? 0, queued, backfillComplete: sync.backfillComplete === true, running: sync.state === "checking" });
    if (finished) await setOnboarding(user, { ...o, doneAt: new Date(nowMs).toISOString() }, store, nowMs);
    return view ? { onboarding: view } : {};
  } catch { return {}; }
}
/** The user saw the "finished" notice: never show it again. Only a finished onboarding can be marked. */
export async function markOnboardingSeen(user: AuthenticatedUser, nowMs: number, store: OnboardingStore = pg): Promise<boolean> {
  const o = await onboardingOf(user, store, nowMs);
  if (!o.doneAt) return false;
  if (!o.seenAt) await setOnboarding(user, { ...o, seenAt: new Date(nowMs).toISOString() }, store, nowMs);
  return true;
}
/** Tests: forget what was cached. */
export function resetOnboardingCache(): void { cache.clear(); }
