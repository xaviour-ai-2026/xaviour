/**
 * Production identity: invite-token exchange → signed session cookie.
 *
 * The app is invite/allowlist controlled: nobody can self-register. The
 * founder mints a signed INVITE token out of band (scripts/mint-invite.ts,
 * signed with the production signing secret from Secrets Manager); exchanging
 * it at /api/auth/invite creates the tenant+user rows and sets a signed,
 * expiring SESSION cookie. A Google reviewer gets an ordinary invite into an
 * isolated tenant — the same production code path and controls as everyone.
 *
 * Invite and session use DIFFERENT HKDF purposes from the same signing root,
 * so an invite token can never pass as a session cookie or vice versa. Both
 * carry absolute expiries — fail closed. No Google identity here: Google
 * OAuth connects mailboxes to an already-authenticated user, never signs in.
 */
import { randomBytes } from "node:crypto";
import { deriveSigningKey, signPayload, verifyPayload } from "../crypto";
import type { AuthenticatedUser, SessionProvider } from "./index";

export const PROD_SESSION_COOKIE = "xav_session";
/** Absolute browser-session lifetime. Sessions are stateless (no server-side
 * store), so this bound is the only revocation for a copied cookie after sign-out.
 * CASA 2.2.3: a non-revocable stateless token must expire within 24 h — this
 * value and the cookie Max-Age in the callback route MUST stay aligned. */
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
/** The same bound in seconds, for cookie Max-Age (single source of truth). */
export const SESSION_TTL_SECONDS = SESSION_TTL_MS / 1000;
const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

interface SessionPayload {
  sid: string;
  uid: string;
  tid: string;
  exp: number;
}

export interface InvitePayload {
  /** Tenant the invitee lands in — the reviewer gets a dedicated one. */
  tid: string;
  uid: string;
  exp: number;
  /** Random id so individual invites are distinguishable in audit trails. */
  jti: string;
}

export class ProdSessionProvider implements SessionProvider {
  async fromCookieHeader(cookieHeader: string | null): Promise<AuthenticatedUser | null> {
    if (!cookieHeader) return null;
    const match = cookieHeader.split(/;\s*/).find((c) => c.startsWith(`${PROD_SESSION_COOKIE}=`));
    if (!match) return null;
    const key = await deriveSigningKey("prod-session");
    const p = verifyPayload<SessionPayload>(match.slice(PROD_SESSION_COOKIE.length + 1), key);
    if (!p?.sid || !p.uid || !p.tid || typeof p.exp !== "number") return null;
    if (p.exp < Date.now()) return null; // fail closed on expiry
    return { sessionId: p.sid, userId: p.uid, tenantId: p.tid };
  }
}

/** Mint an invite token (founder tooling; requires the production signing secret). */
export async function mintInviteToken(
  tenantId: string,
  userId: string,
  ttlMs: number = DEFAULT_INVITE_TTL_MS,
): Promise<string> {
  if (!ID_RE.test(tenantId) || !ID_RE.test(userId)) throw new Error("Invalid tenant/user id shape.");
  const key = await deriveSigningKey("invite");
  const payload: InvitePayload = {
    tid: tenantId,
    uid: userId,
    exp: Date.now() + ttlMs,
    jti: randomBytes(8).toString("hex"),
  };
  return signPayload(payload, key);
}

/** Verify an invite token; null on any mismatch or expiry. */
export async function verifyInviteToken(token: string): Promise<InvitePayload | null> {
  const key = await deriveSigningKey("invite");
  const p = verifyPayload<InvitePayload>(token, key);
  if (!p?.tid || !p.uid || !p.jti || typeof p.exp !== "number") return null;
  if (!ID_RE.test(p.tid) || !ID_RE.test(p.uid)) return null;
  if (p.exp < Date.now()) return null;
  return p;
}

/** Mint the session cookie VALUE for a just-verified invite. */
export async function mintProdSessionCookie(user: { tenantId: string; userId: string }): Promise<string> {
  const key = await deriveSigningKey("prod-session");
  const payload: SessionPayload = {
    sid: randomBytes(16).toString("hex"),
    uid: user.userId,
    tid: user.tenantId,
    exp: Date.now() + SESSION_TTL_MS,
  };
  return signPayload(payload, key);
}
