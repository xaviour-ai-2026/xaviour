/**
 * Application identity boundary. OAuth and the token vault only ever see an
 * AuthenticatedUser — WHO is signed in and under WHICH tenant — never how
 * sign-in happened. Phase 5 swaps the dev provider for Cognito/Auth.js behind
 * this same interface; nothing in the Google layer changes.
 *
 * Dev provider: a signed cookie carrying {sessionId, userId, tenantId},
 * HMAC-signed with a key derived from the KEK. Deterministic dev users
 * ("a", "b", …) let two browsers exercise true multi-user isolation locally.
 * Production refuses the dev provider outright.
 *
 * TRANSPORT, NOT IDENTITY. A native client cannot carry a browser cookie, so
 * the same signed payload is also accepted as `Authorization: Bearer <token>`
 * (MobileSessionProvider). This is deliberately a second TRANSPORT over one
 * identity model — not a second auth system: same HKDF-from-KEK signing, same
 * AuthenticatedUser out, same production refusal. Tenant, user and Google
 * account are still resolved server-side; the token names a session and
 * nothing else. Use `resolveUser(request)` and never a per-route header read.
 */
import { randomBytes } from "node:crypto";
import { deriveSigningKey, signPayload, verifyPayload } from "../crypto";
import { ProdSessionProvider } from "./prodSession";
import { getMobileSessions, looksLikeMobileToken } from "./mobileSessions";
import { mobileAuthEnabled } from "../google/mobileOAuth";
import { scopesAllow } from "./tokenScopes";

export interface AuthenticatedUser {
  userId: string;
  tenantId: string;
  sessionId: string;
  /** XAV-101: present only for a connected app's scoped token. Absent = a full session (browser cookie or iOS). */
  scopes?: readonly string[];
}

export interface SessionProvider {
  /** Resolve the session from a Cookie header value; null when absent/invalid. */
  fromCookieHeader(cookieHeader: string | null): Promise<AuthenticatedUser | null>;
}

export const DEV_SESSION_COOKIE = "xav_dev_session";
const DEV_TENANT = "dev-tenant-1";

interface CookiePayload {
  sid: string;
  uid: string;
  tid: string;
}

/**
 * Local development identity. Accepts EITHER cookie (2026-09-07):
 *   xav_dev_session — the deterministic dev users ("a"/"b"), unchanged;
 *   xav_session     — the real Google sign-in cookie, so "Continue with Google" works locally.
 * Before this, the sign-in flow minted xav_session while this provider only ever read
 * xav_dev_session, so a successful local sign-in resolved to no session and bounced straight
 * back to the sign-in screen. The prod cookie is NOT verified here: it is delegated to
 * ProdSessionProvider, which applies the same HMAC over the same derived key and the same
 * fail-closed expiry check it applies in production. Nothing is trusted that production
 * would reject, and this class is never constructed when NODE_ENV=production.
 */
class DevSessionProvider implements SessionProvider {
  private readonly prod = new ProdSessionProvider();

  async fromCookieHeader(cookieHeader: string | null): Promise<AuthenticatedUser | null> {
    if (!cookieHeader) return null;
    const match = cookieHeader
      .split(/;\s*/)
      .find((c) => c.startsWith(`${DEV_SESSION_COOKIE}=`));
    if (match) {
      const key = await deriveSigningKey("dev-session");
      const p = verifyPayload<CookiePayload>(match.slice(DEV_SESSION_COOKIE.length + 1), key);
      if (p?.sid && p.uid && p.tid) return { sessionId: p.sid, userId: p.uid, tenantId: p.tid };
    }
    // No dev cookie, or one that failed its own signature: fall back to the production verifier.
    return this.prod.fromCookieHeader(cookieHeader);
  }
}

let provider: SessionProvider | null = null;

export function getSessionProvider(): SessionProvider {
  if (!provider) {
    // Invite-exchange sessions only in production; the deterministic dev
    // provider never authenticates prod. (prodSession imports only types from
    // this module, so the static import is cycle-free.)
    provider =
      process.env.NODE_ENV === "production" ? new ProdSessionProvider() : new DevSessionProvider();
  }
  return provider;
}

/** Mint a signed dev-session cookie VALUE for deterministic dev user "a"/"b"/…. */
export async function mintDevSessionCookie(user: string): Promise<string> {
  if (!/^[a-z0-9-]{1,32}$/.test(user)) throw new Error("Invalid dev user name.");
  const key = await deriveSigningKey("dev-session");
  const payload: CookiePayload = {
    sid: randomBytes(16).toString("hex"),
    uid: `dev-user-${user}`,
    tid: DEV_TENANT,
  };
  return signPayload(payload, key);
}

// ─────────────────────────────────────────────────────────────────────────────
// Mobile transport

/** The scheme iOS sends. Bearer only — no query params, no custom header. */
const BEARER_PREFIX = "Bearer ";

/** Mobile sessions are longer-lived than a browser tab but still bounded. */
const MOBILE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

interface MobilePayload extends CookiePayload {
  /** Absolute expiry (ms epoch). A signed token with no expiry is a liability. */
  exp: number;
}

class MobileSessionProvider {
  /** Resolve from an Authorization header; null when absent/invalid/expired. */
  async fromAuthorizationHeader(header: string | null): Promise<AuthenticatedUser | null> {
    if (!header || !header.startsWith(BEARER_PREFIX)) return null;
    const key = await deriveSigningKey("mobile-session");
    const p = verifyPayload<MobilePayload>(header.slice(BEARER_PREFIX.length).trim(), key);
    if (!p?.sid || !p.uid || !p.tid || typeof p.exp !== "number") return null;
    // Fail closed on expiry: an old token on a lost phone stops working.
    if (p.exp < Date.now()) return null;
    return { sessionId: p.sid, userId: p.uid, tenantId: p.tid };
  }
}

let mobileProvider: MobileSessionProvider | null = null;

function getMobileSessionProvider(): MobileSessionProvider {
  if (process.env.NODE_ENV === "production") {
    // Same refusal as the cookie provider: no deterministic dev identity in prod.
    throw new Error("No production session provider configured (Phase 5).");
  }
  if (!mobileProvider) mobileProvider = new MobileSessionProvider();
  return mobileProvider;
}

/**
 * THE session entry point for every authenticated route. Tries the browser
 * cookie, then the mobile bearer token. Routes must call this rather than
 * reading headers themselves, so both clients are authorized identically and
 * a new transport can never be added by editing one route in isolation.
 */
// XAV-101: requests whose token was valid but whose scopes do not cover the route. resolveUser answers null for them
// (so all 20 callers fail closed without knowing about scopes); the two main entry points ask here to say 403
// "insufficient_scope" instead of 401.
const scopeDenials = new WeakSet<Request>();
export const scopeDenied = (request: Request): boolean => scopeDenials.has(request);

export async function resolveUser(request: Request): Promise<AuthenticatedUser | null> {
  const fromCookie = await getSessionProvider().fromCookieHeader(request.headers.get("cookie"));
  if (fromCookie) return fromCookie;
  const header = request.headers.get("authorization");
  // Opaque mobile sessions (Phase 2B): minted only by the native Google
  // exchange, stored hashed, revocable. Consulted in EVERY environment where
  // native auth is switched on — production keeps the switch off until a
  // production iOS OAuth client exists, so nothing there changes today.
  if (header?.startsWith(BEARER_PREFIX)) {
    const token = header.slice(BEARER_PREFIX.length).trim();
    if (looksLikeMobileToken(token)) {
      const user = await (await getMobileSessions()).resolve(token);
      // Full (unscoped) sessions exist only where native sign-in is switched on. A connected app's scoped token
      // (XAV-101) is made from a signed-in browser and does not depend on that switch.
      if (user && !user.scopes && !mobileAuthEnabled()) return null;
      // A scoped token only reaches the routes its scopes cover (tokenScopes.ts); anything unlisted is refused.
      if (user?.scopes && !scopesAllow(user.scopes, request.method, new URL(request.url).pathname)) { scopeDenials.add(request); return null; }
      return user;
    }
  }
  // The signed dev bearer (deterministic dev users) stays dev-only forever;
  // in prod the cookie session and the opaque mobile session are the only
  // accepted transports.
  if (process.env.NODE_ENV === "production") return null;
  return getMobileSessionProvider().fromAuthorizationHeader(header);
}

/** Mint a signed mobile session token for deterministic dev user "a"/"b"/…. */
export async function mintMobileSessionToken(
  user: string,
): Promise<{ token: string; userId: string; expiresAt: string }> {
  if (!/^[a-z0-9-]{1,32}$/.test(user)) throw new Error("Invalid dev user name.");
  const key = await deriveSigningKey("mobile-session");
  const expiresAt = Date.now() + MOBILE_SESSION_TTL_MS;
  const payload: MobilePayload = {
    sid: randomBytes(16).toString("hex"),
    uid: `dev-user-${user}`,
    tid: DEV_TENANT,
    exp: expiresAt,
  };
  return {
    token: signPayload(payload, key),
    userId: payload.uid,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}
