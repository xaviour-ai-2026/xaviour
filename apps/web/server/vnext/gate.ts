/**
 * Server-side gate for the vNext web experience (/vnext, /vnext/assets/*, /api/vnext/*). The existing app never reads
 * it: with the gate off, nothing in Xaviour changes, and / stays the current product. Off by default. vNext is
 * reachable only when ALL of these hold:
 *   1. XAVIOUR_VNEXT_ENABLED is exactly "true" (absent, "1", "TRUE"...: off);
 *   2. the authenticated session's tenant AND user appear together on XAVIOUR_VNEXT_ALLOWED_USERS
 *      (comma-separated "tenantId:userId" pairs). A user id alone never matches: ids are only unique per tenant;
 *   3. in a DEPLOYED environment (XAVIOUR_ENV names anything but local/test, or a deployed database is configured via
 *      XAVIOUR_DB_HOST, which every deployed stack sets) the allow-list must hold exactly ONE pair, OR the early beta is
 *      open (XAVIOUR_VNEXT_BETA_CAP > 0, server/vnext/beta.ts: capped self-enrolment recorded in vnext_enrollment).
 *      A widened allow-list still fails closed instead of exposing vNext to more people.
 * Both values are task-definition environment, read on the server only. Identity comes from the session the caller
 * resolved; nothing in a request (query, body, header) can name a user. Everyone else gets 404, as if vNext did not exist.
 */
import type { AuthenticatedUser } from "../identity";

type Env = Record<string, string | undefined>;

/** Environment names a local process may carry. Any other value (production, prod, dev, staging...) is deployed. */
const LOCAL_ENVS = new Set(["", "local", "test"]);

/** A deployed process: a non-local environment name, or a deployed database. */
export function isDeployed(env: Env = process.env): boolean {
  return !LOCAL_ENVS.has(env.XAVIOUR_ENV ?? "") || Boolean(env.XAVIOUR_DB_HOST);
}

/** The exact (tenant, user) pairs on the allow-list. Malformed entries are dropped, never widened. */
export function allowedPairs(env: Env = process.env): Set<string> {
  const pairs = (env.XAVIOUR_VNEXT_ALLOWED_USERS ?? "").split(",").map((s) => s.trim()).filter((s) => /^[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,64}$/.test(s));
  return new Set(pairs);
}

/** The flag and the environment rule, before any session work: off means every vNext route answers 404. */
export function vnextFeatureOn(env: Env = process.env): boolean {
  if (env.XAVIOUR_VNEXT_ENABLED !== "true") return false;
  return isDeployed(env) ? allowedPairs(env).size === 1 || betaOpen(env) : true;
}

/**
 * Matter reconciliation pilot (vnext/src/system.ts `reconcile`): on for exactly ONE (tenant, user) pair, named by
 * XAVIOUR_VNEXT_RECONCILE_USER as "tenantId:userId". The same rule in every environment, production included (owner
 * pilot, 12 Nov 2026): the variable is not set in production until the owner approves it, so absent means off there. Every place
 * that builds a user's engine (the read from durable state, the stored-data read, the ingest) asks this one function,
 * so a card is never grouped one way when mail is read and another way when it is shown. Absent or malformed: off.
 */
export function reconcileFor(user: { tenantId: string; userId: string }, env: Env = process.env): boolean {
  const pair = (env.XAVIOUR_VNEXT_RECONCILE_USER ?? "").trim();
  if (!/^[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,64}$/.test(pair)) return false;
  return pair === `${user.tenantId}:${user.userId}`;
}

/**
 * Who gets the Brief (release 112). Its own switch, apart from matter reconciliation above, which stays a one-account
 * pilot: opening the Brief must not change how anyone's cards are grouped.
 *   XAVIOUR_VNEXT_BRIEF_USERS = "all"       every user who already has vNext access (admission is unchanged: the
 *                                           allow-list, the invite list and the early-access cap decide that)
 *                             = "t:u,t:u"   exactly those pairs (malformed entries are dropped, never widened)
 *                             absent        the reconciliation pilot pair only, as before release 112
 * The per-feature switches (page, island, shadow reading, Tidy) still have to be "on" as well (briefShadow.ts).
 */
export function briefUser(user: { tenantId: string; userId: string }, env: Env = process.env): boolean {
  const raw = (env.XAVIOUR_VNEXT_BRIEF_USERS ?? "").trim();
  if (raw === "all") return true;
  if (raw === "") return reconcileFor(user, env);
  const pairs = raw.split(",").map((s) => s.trim()).filter((s) => /^[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,64}$/.test(s));
  return pairs.includes(`${user.tenantId}:${user.userId}`) || reconcileFor(user, env);
}

/** The early beta is open when a positive, sane cap is configured (beta.ts owns the full parsing and the enrolment). */
export function betaOpen(env: Env = process.env): boolean {
  const raw = env.XAVIOUR_VNEXT_BETA_CAP;
  if (raw === undefined || raw.trim() === "") return false;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 1000;
}

/**
 * Beta onboarding (td77): XAVIOUR_BETA_ONBOARDING exactly "on" switches the 20-place beta journey on — first-time
 * sign-ins land on Welcome (not straight on Google consent), consent enrols into the capped beta, the root serves
 * Dock & Focus to enrolled users, and the per-user/per-IP request limits apply. Absent or anything else: today's
 * behaviour, unchanged. Admission caps are untouched by this flag.
 */
export function betaOnboardingOn(env: Env = process.env): boolean {
  return env.XAVIOUR_BETA_ONBOARDING === "on";
}

/**
 * Dock & Focus as the default app (td79): XAVIOUR_DOCK_DEFAULT exactly "on" (or beta onboarding on) → the root sends
 * every user who already has vNext access to /dock, and Dock (page, assets, revise) opens to all of them, not only the
 * V4 list. Who has access is unchanged (allow-list or beta enrolment); no Welcome pages, no new admissions.
 */
export function dockDefaultOn(env: Env = process.env): boolean {
  return betaOnboardingOn(env) || env.XAVIOUR_DOCK_DEFAULT === "on";
}

/** May this authenticated user use vNext? False for no session, the gate off, or not on the list. */
export function vnextAllowed(user: AuthenticatedUser | null, env: Env = process.env): boolean {
  if (!user || !vnextFeatureOn(env)) return false;
  return allowedPairs(env).has(`${user.tenantId}:${user.userId}`);
}

/** Exact (tenant, user) pairs on the V4 list (XAVIOUR_VNEXT_V4_USERS); malformed entries are dropped, never widened. */
export function v4Pairs(env: Env = process.env): Set<string> {
  return new Set((env.XAVIOUR_VNEXT_V4_USERS ?? "").split(",").map((s) => s.trim()).filter((s) => /^[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,64}$/.test(s)));
}
