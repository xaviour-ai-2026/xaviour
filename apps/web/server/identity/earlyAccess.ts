/**
 * Early Access capacity gate (2026-09-23) — the production admission decision.
 *
 * A verified Google identity is admitted when it is already an admitted user,
 * or when there is still a place under the cap (td77: an invitation is permission
 * to take a place, never an extra place — admissionFor). The decision is made in ONE database call
 * (early_access_admit, migration 0013): count → insert under an advisory lock,
 * inside the caller's tenant transaction, so two simultaneous sign-ups at the
 * last place can never both get in, and a refused identity leaves no tenant,
 * no user row and no session behind. Nothing here trusts client input.
 *
 * Admin control without touching auth code: XAVIOUR_EARLY_ACCESS_CAP on the
 * task definition (default 10; 0 closes sign-ups to new users — existing users
 * keep working), plus XAVIOUR_EARLY_ACCESS_INVITE_ONLY=on so only emails on the
 * SSM allowlist may take one of those places.
 */
import { withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "./index";

export const DEFAULT_EARLY_ACCESS_CAP = 10;

/** The hard cap on admitted production users; a bad value falls back to the default, never to "unlimited". */
export function earlyAccessCap(env: Record<string, string | undefined> = process.env): number {
  const raw = env.XAVIOUR_EARLY_ACCESS_CAP;
  if (raw === undefined || raw.trim() === "") return DEFAULT_EARLY_ACCESS_CAP;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_EARLY_ACCESS_CAP;
}

/**
 * The admission rule both sign-ins (web callback, iOS exchange) apply. Every new person takes one place under the ONE
 * cap, invited or not, so admitted users (existing + invited + public) can never exceed it; the database call stays the
 * atomic arbiter. XAVIOUR_EARLY_ACCESS_INVITE_ONLY exactly "on": a person NOT on the allowlist gets cap 0 — refused
 * unless already admitted (existing users always get in); absent: first come under the cap, as before.
 */
export function admissionFor(invited: boolean, env: Record<string, string | undefined> = process.env): { override: false; cap: number } {
  const inviteOnly = env.XAVIOUR_EARLY_ACCESS_INVITE_ONLY === "on";
  return { override: false, cap: inviteOnly && !invited ? 0 : earlyAccessCap(env) };
}

export interface AdmissionResult {
  admitted: boolean;
  /** Admitted users after this call (the count the cap is compared against). */
  admittedCount: number;
  /** True when this call created the tenant/user (a brand-new admission). */
  created: boolean;
}

/**
 * Admit (or refuse) the identity behind `user`. `override` = the allowlist named
 * this verified email: admitted even when full, still counted.
 */
export async function admitEarlyAccess(user: AuthenticatedUser, opts: { override: boolean; cap?: number }): Promise<AdmissionResult> {
  const cap = opts.cap ?? earlyAccessCap();
  return withTenantTransaction(user, async ({ client, tenantId, userId }) => {
    const r = await client.query<{ admitted: boolean; admitted_count: number; created: boolean }>(
      `SELECT admitted, admitted_count, created FROM early_access_admit($1, $2, $3, $4)`,
      [tenantId, userId, cap, opts.override],
    );
    const row = r.rows[0];
    if (!row) throw new Error("early_access_admit returned no row");
    return { admitted: row.admitted === true, admittedCount: Number(row.admitted_count), created: row.created === true };
  });
}
