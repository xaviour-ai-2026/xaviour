/**
 * "Connect Lumen" (XAV-101): mint, list and revoke scoped `xms_` tokens for the owner's Lumen browser shell.
 * Routes (wired in http.ts, browser session only: a token can never make or revoke tokens):
 *   GET  /api/vnext/tokens               → { tokens: [{ id, scopes, createdAt, expiresAt, lastSeenAt }], grantable, max }
 *   POST /api/vnext/tokens { scopes }    → { token, id, scopes, expiresAt }   the token is shown ONCE and never stored
 *   POST /api/vnext/tokens/:id/revoke    → { ok: true }
 * Rules: scopes come from tokenScopes.GRANTABLE only (read, act; never send in v1); at most MAX_ACTIVE live tokens per
 * user, so a forgotten one must be revoked before a sixth is made; lifetime is the shared 30 days. Nothing here logs a
 * token. The store keeps only its SHA-256 (mobileSessions.ts).
 */
import type { AuthenticatedUser } from "../identity";
import { getMobileSessions, type MobileSessions } from "../identity/mobileSessions";
import { GRANTABLE, grantableScopes } from "../identity/tokenScopes";

export const LUMEN_CLIENT = "lumen";
export const MAX_ACTIVE = 5;
type Out = { status: number; body: unknown };
type Who = Pick<AuthenticatedUser, "tenantId" | "userId">;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const view = (r: { id: string; scopes: string[] | null; createdAt: string; expiresAt: string; lastSeenAt: string | null }) =>
  ({ id: r.id, scopes: r.scopes ?? [], createdAt: r.createdAt, expiresAt: r.expiresAt, lastSeenAt: r.lastSeenAt });

/** One entry for the three routes. `rest` is the path after /api/vnext/tokens ("" | "/<id>/revoke"). */
export async function lumenTokensRoute(user: Who, method: string, rest: string, body: unknown, sessions?: MobileSessions): Promise<Out> {
  const ms = sessions ?? (await getMobileSessions());
  if (rest === "" && method === "GET") {
    return { status: 200, body: { tokens: (await ms.listActive(user, LUMEN_CLIENT)).map(view), grantable: GRANTABLE, max: MAX_ACTIVE } };
  }
  if (rest === "" && method === "POST") {
    const scopes = grantableScopes((body as { scopes?: unknown } | null)?.scopes);
    if (!scopes) return { status: 400, body: { error: "invalid_request", reasons: ["SCOPES"] } };
    if ((await ms.listActive(user, LUMEN_CLIENT)).length >= MAX_ACTIVE) return { status: 409, body: { error: "too_many_tokens", max: MAX_ACTIVE } };
    const minted = await ms.mint(user, LUMEN_CLIENT, scopes);
    console.log(`[vnext] lumen token minted (scopes ${scopes.join("+")})`);   // never the token, never who
    return { status: 200, body: { token: minted.token, id: minted.sessionId, scopes, expiresAt: minted.expiresAt } };
  }
  const m = /^\/([^/]{1,64})\/revoke$/.exec(rest);
  if (m && method === "POST") {
    if (!UUID.test(m[1]!)) return { status: 400, body: { error: "invalid_request", reasons: ["ID"] } };
    // Only this client's tokens are revocable here: the phone's own session is ended from the phone.
    const mine = (await ms.listActive(user, LUMEN_CLIENT)).some((t) => t.id === m[1]);
    if (!mine || !(await ms.revokeById(user, m[1]!))) return { status: 404, body: { error: "not_found" } };
    console.log("[vnext] lumen token revoked");
    return { status: 200, body: { ok: true } };
  }
  return { status: m || rest === "" ? 405 : 404, body: { error: m || rest === "" ? "method_not_allowed" : "not_found" } };
}
