/**
 * Development-only fault switch for the send path, so the "outcome unknown" recovery can be proven against a real
 * test mailbox. `XAVIOUR_DEV_FAULT=send_outcome_lost` makes the adapter throw AFTER Gmail accepted the send: the email
 * really leaves, but the engine never hears back (the network-drop case recovery exists for).
 * Inert unless XAVIOUR_ENV is something other than "production" AND the variable is set explicitly; production runs
 * with XAVIOUR_ENV=production, so this can never fire there.
 */
export type DevFault = "send_outcome_lost";

export function devFault(name: DevFault, env: Record<string, string | undefined> = process.env): boolean {
  if (env.XAVIOUR_ENV === "production") return false;
  return env.XAVIOUR_DEV_FAULT === name;
}

/**
 * Development-only test scope, so an end-to-end run cannot reach beyond what was authorised (V4 e2e, 26 Oct: a cleanup
 * touched real mail). Both inert under XAVIOUR_ENV=production or when unset.
 *   XAVIOUR_DEV_MAILBOX_SCOPE_LABEL  archive only messages carrying this Gmail label (e.g. the seeder's)
 *   XAVIOUR_DEV_ALLOWED_RECIPIENTS   send only drafts addressed entirely within this comma-separated list
 */
export function devScope(env: Record<string, string | undefined> = process.env): { label: string | null; recipients: Set<string> | null } {
  if (env.XAVIOUR_ENV === "production") return { label: null, recipients: null };
  const label = env.XAVIOUR_DEV_MAILBOX_SCOPE_LABEL?.trim() || null;
  const list = (env.XAVIOUR_DEV_ALLOWED_RECIPIENTS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return { label, recipients: list.length ? new Set(list) : null };
}
