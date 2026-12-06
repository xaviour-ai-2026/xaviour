/**
 * Sign-in AUTHORIZATION: which Xaviour tenant/user is this verified Google
 * identity, and is it on the founder's override list? Server-authoritative
 * only — nothing here ever trusts a client-supplied tenantId, userId, or
 * invitation claim.
 *
 * Since 2026-09-23 production admission is the Early Access capacity gate
 * (server/identity/earlyAccess.ts, migration 0013). The JSON array in the
 * /xaviour/prod/invited_emails SSM parameter is no longer the gate: it is the
 * OVERRIDE — a listed email is admitted even when the cap is full (and still
 * counted). Comparison is case-insensitive and only ever against an email
 * Google marked verified.
 *
 * Provisioning: tenant/user ids derive DETERMINISTICALLY from the stable
 * Google `sub`, so a returning identity resolves to the same single-user
 * tenant every time — no duplicate accounts, no lookup table, and removing
 * an email from the allowlist locks the account out on next sign-in.
 */
import { createHash } from "node:crypto";
import { readAllowlistJson } from "./allowlist";

/**
 * The allowlist source. Production reads ONLY the dedicated SSM parameter
 * (server/identity/allowlist.ts) and fails closed. Development may instead name its testers in XAVIOUR_DEV_INVITED_EMAILS
 * (comma-separated) — there is no local secret item to hold them, and without
 * this a developer can never get past their own sign-in screen. The identity is
 * still proven by a real Google OAuth round trip; this only decides who is
 * authorized, and the env var is ignored outright in production.
 */
async function allowlistJson(): Promise<string | null> {
  const isProd = process.env.NODE_ENV === "production" || process.env.XAVIOUR_ENV === "production";
  if (!isProd) {
    const dev = process.env.XAVIOUR_DEV_INVITED_EMAILS?.trim();
    if (dev) return JSON.stringify(dev.split(",").map((e) => e.trim()).filter(Boolean));
  }
  return readAllowlistJson();
}

/** Case-insensitive membership in the invited_emails override list (no list = nobody overrides). */
export async function isInvited(verifiedEmail: string): Promise<boolean> {
  const raw = await allowlistJson();
  if (!raw) return false;
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!Array.isArray(list)) return false;
  const needle = verifiedEmail.toLowerCase();
  return list.some((e) => typeof e === "string" && e.toLowerCase() === needle);
}

/** Stable tenant/user ids for a Google identity. One tenant per user in V1. */
export function identityIdsFor(googleSub: string): { tenantId: string; userId: string } {
  const h = createHash("sha256").update(`xaviour-identity-v1:${googleSub}`, "utf8").digest("hex").slice(0, 20);
  return { tenantId: `t-g-${h}`, userId: `u-g-${h}` };
}
