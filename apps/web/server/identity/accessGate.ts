/**
 * Temporary pre-launch OUTER gate for app.xaviour.ai.
 *
 * A site password (Secrets Manager `access_password`, never in source or the
 * client) unlocks only the SIGN-IN SURFACE — every private API still requires
 * a real invited session; RLS and tenant checks are untouched. Successful
 * entry issues a signed, expiring, HttpOnly cookie so the password is typed
 * once, and the cookie carries only a signed timestamp — never the password.
 *
 * Verification hashes both sides before timingSafeEqual, so comparison time
 * is independent of both content and length. Failed attempts are rate-limited
 * per client IP in process memory (one task; good enough for a pre-launch
 * gate, and no new infrastructure).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { getSecretProvider } from "../secrets";
import { deriveSigningKey, signPayload, verifyPayload } from "../crypto";

export const ACCESS_COOKIE = "xav_access";
const ACCESS_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

interface AccessPayload {
  v: 1;
  exp: number;
}

/** Constant-time password check against the configured gate password. */
export async function verifyAccessPassword(candidate: string): Promise<boolean> {
  const expected = await getSecretProvider().get("access_password");
  if (!expected || !candidate) return false;
  const a = createHash("sha256").update(candidate, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

export async function mintAccessCookie(): Promise<string> {
  const key = await deriveSigningKey("access-gate");
  const payload: AccessPayload = { v: 1, exp: Date.now() + ACCESS_TTL_MS };
  return signPayload(payload, key);
}

export async function hasValidAccessCookie(cookieHeader: string | null): Promise<boolean> {
  if (!cookieHeader) return false;
  const match = cookieHeader.split(/;\s*/).find((c) => c.startsWith(`${ACCESS_COOKIE}=`));
  if (!match) return false;
  const key = await deriveSigningKey("access-gate");
  const p = verifyPayload<AccessPayload>(match.slice(ACCESS_COOKIE.length + 1), key);
  return !!p && p.v === 1 && typeof p.exp === "number" && p.exp > Date.now();
}

// ── failed-attempt limiter (per IP, memory-only, expired-bucket eviction) ──
const WINDOW_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 10;
const attempts = new Map<string, { count: number; resetAt: number }>();

export function attemptAllowed(ip: string): boolean {
  const now = Date.now();
  for (const [k, v] of attempts) if (v.resetAt < now) attempts.delete(k);
  const bucket = attempts.get(ip);
  if (!bucket || bucket.resetAt < now) {
    attempts.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= MAX_ATTEMPTS;
}
