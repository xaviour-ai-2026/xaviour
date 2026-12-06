/**
 * vNext early beta: a capped, self-service enrolment BEHIND the existing allow-list, never instead of it.
 *
 * Who may use vNext in a deployed environment:
 *   1. the (tenant, user) pairs on XAVIOUR_VNEXT_ALLOWED_USERS (gate.ts; unchanged), and
 *   2. users with an active row in vnext_enrollment (0017; written only by the operator or by vnext_beta_enroll, 0019).
 * Who may enrol: a signed-in, Early-Access-admitted user with a connected Google account, while fewer than
 * XAVIOUR_VNEXT_BETA_CAP public seats are taken. Internal identities (the SSM invite list, or an allow-listed pair)
 * enrol without taking a seat. The cap is enforced in the database under an advisory lock, so two simultaneous
 * enrolments at the last seat can never both succeed. Absent or invalid cap = 0 = enrolment closed (existing rows keep working).
 *
 * Welcome: a public enrolment stamps welcome_eligible_at once; welcome_sent_at is never set here. The email itself is a
 * DRAFT constant below; there is no sender in this module, on purpose.
 */
import { withTenantTransaction } from "../db";
import { isInvited } from "../identity/googleSignin";
import type { AuthenticatedUser } from "../identity";
import { getVault } from "../vault";
import { allowedPairs } from "./gate";

type Env = Record<string, string | undefined>;

/** Public seats available to the beta. Absent, empty or malformed → 0 (closed), never unlimited. */
export function betaCap(env: Env = process.env): number {
  const raw = env.XAVIOUR_VNEXT_BETA_CAP;
  if (raw === undefined || raw.trim() === "") return 0;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 1000 ? n : 0;
}

/** Internal = the founder's invite list names the verified email, or the pair is on the vNext allow-list. Never takes a seat. */
export async function isInternalIdentity(user: AuthenticatedUser, email: string | null, env: Env = process.env, invited: (e: string) => Promise<boolean> = isInvited): Promise<boolean> {
  if (allowedPairs(env).has(`${user.tenantId}:${user.userId}`)) return true;
  return email ? invited(email) : false;
}

export type EnrollResult =
  | { ok: true; created: boolean; seatsUsed: number }
  | { ok: false; reason: "full" | "not_connected" | "closed"; seatsUsed: number };

/** Is this user already enrolled (an active row)? Read under the user's own tenant context (RLS). */
export async function isEnrolled(user: AuthenticatedUser): Promise<boolean> {
  return withTenantTransaction(user, async ({ client, tenantId, userId }) => {
    const r = await client.query(`SELECT 1 FROM vnext_enrollment WHERE tenant_id = $1 AND user_id = $2 AND unenrolled_at IS NULL LIMIT 1`, [tenantId, userId]);
    return (r.rowCount ?? 0) > 0;
  });
}

/** Seats taken right now (public rows only), for the enrol page. */
export async function betaSeatsUsed(user: AuthenticatedUser): Promise<number> {
  return withTenantTransaction(user, async ({ client }) => {
    const r = await client.query<{ n: number }>(`SELECT vnext_beta_seats_used() AS n`);
    return Number(r.rows[0]?.n ?? 0);
  });
}

/**
 * Enrol the signed-in user with their usable Google account. The database function decides; this only chooses the
 * account and classifies the identity. Closed cap → refused before any database work, unless the identity is internal.
 */
export async function enrollInBeta(user: AuthenticatedUser, env: Env = process.env): Promise<EnrollResult> {
  const accounts = await (await getVault()).listAccounts(user);
  const usable = accounts.find((a) => !a.revokedAt && !a.reconnectRequiredAt && a.encryptedRefreshToken);
  if (!usable) return { ok: false, reason: "not_connected", seatsUsed: await betaSeatsUsed(user) };
  const internal = await isInternalIdentity(user, usable.email ?? null, env);
  const cap = betaCap(env);
  if (cap === 0 && !internal) return { ok: false, reason: "closed", seatsUsed: await betaSeatsUsed(user) };
  return withTenantTransaction(user, async ({ client, tenantId, userId }) => {
    const r = await client.query<{ enrolled: boolean; seats_used: number; created: boolean; reason: string }>(
      `SELECT enrolled, seats_used, created, reason FROM vnext_beta_enroll($1, $2, $3, $4, $5)`,
      [tenantId, userId, usable.id, cap, internal],
    );
    const row = r.rows[0];
    if (!row) throw new Error("vnext_beta_enroll returned no row");
    const seatsUsed = Number(row.seats_used);
    if (row.enrolled) return { ok: true, created: row.created === true, seatsUsed };
    return { ok: false, reason: row.reason === "not_connected" ? "not_connected" : "full", seatsUsed };
  });
}

/* ───────── Welcome email: DRAFT ONLY. Nothing in this repository sends it yet. ───────── */
export const WELCOME_EMAIL = {
  subject: "Welcome to Xaviour",
  body: [
    "You're in the Xaviour early beta. Thank you.",
    "",
    "Xaviour reads what arrives and surfaces what needs your attention, so you don't have to manage email.",
    "",
    "Start with Now: it's the few things that need you today.",
    "When Xaviour gets something wrong, say so on the card (\"Not right?\"). It learns from you.",
    "Use the Feedback button, bottom-left, as often as you like. Every note reaches us.",
    "",
    "Nothing is ever sent without your confirmation.",
    "",
    "— The Xaviour team",
  ].join("\n"),
} as const;

/** The enrol page a signed-in, admitted, not-yet-enrolled user sees instead of a 404 while the beta is open. */
export function enrollPageHtml(state: { full: boolean; notConnected: boolean; seatsUsed: number; cap: number }): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const body = state.full
    ? `<h1>Early beta is currently full.</h1><p>Every place in this round is taken. We'll open more soon, and your sign-in stays valid.</p><p><a href="/classic">Back to Xaviour</a></p>`
    : state.notConnected
      ? `<h1>Connect your mailbox first.</h1><p>Xaviour vNext works from your connected Google account. Connect it in Xaviour, then come back here.</p><p><a href="/classic?connect=1">Connect your mailbox</a></p>`
      : `<h1>Join the Xaviour early beta.</h1><p>Xaviour reads what arrives and surfaces what needs your attention. Nothing is ever sent without your confirmation.</p><p class="seats">${esc(String(Math.max(0, state.cap - state.seatsUsed)))} of ${esc(String(state.cap))} places left.</p><form method="post" action="/api/vnext/enroll"><button type="submit">Join the beta</button></form><p class="fine">Joining lets Xaviour read your connected mailbox to build your canvas. You can leave at any time.</p>`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Xaviour · Early beta</title><style>body{font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;min-height:100dvh;display:grid;place-items:center;background:#edece7;color:#161a1b}main{max-width:460px;padding:36px 40px;background:#fff;border:1px solid #e2e3df;border-radius:20px;box-shadow:0 14px 40px -24px #1c323533}h1{font-size:24px;font-weight:500;letter-spacing:-.5px;margin:0 0 12px}p{margin:8px 0;color:#5d6567}.seats{color:#161a1b;font-weight:550}.fine{font-size:12px;color:#858d8f}button{margin-top:14px;background:#161a1b;color:#fff;border:0;border-radius:12px;padding:11px 18px;font:inherit;font-weight:600;cursor:pointer}a{color:#457bcb}</style><body><main>${body}</main></body></html>`;
}
