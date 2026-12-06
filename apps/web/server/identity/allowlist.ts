/**
 * The Early Access allowlist SOURCE — dedicated authorization configuration,
 * separate from the runtime secret (2026-09-02).
 *
 * Production prefers ONE SSM parameter, /xaviour/prod/invited_emails (name from
 * XAVIOUR_INVITED_EMAILS_PARAM), a JSON array of lowercase addresses. The app
 * task role may only ssm:GetParameter that exact ARN; it cannot write it, and
 * it cannot write the runtime secret.
 *
 * DUAL READ during the migration window: if the parameter is missing,
 * unreadable, malformed, or unexpectedly empty, the legacy `invited_emails`
 * field in the runtime secret is used instead. The two sources are never
 * merged — one valid source wins outright — and if neither yields a non-empty
 * list of addresses, nobody is invited (fail closed). The fallback is removed
 * in a separate controlled change once production has been stable.
 *
 * Nothing here logs an address.
 */
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { getSecretProvider } from "../secrets";

export const DEFAULT_INVITED_EMAILS_PARAM = "/xaviour/prod/invited_emails";

export function invitedEmailsParamName(): string {
  return process.env.XAVIOUR_INVITED_EMAILS_PARAM || DEFAULT_INVITED_EMAILS_PARAM;
}

/** Raw JSON array text, or null. Test seam replaces the whole source. */
export type AllowlistSource = () => Promise<string | null>;

/**
 * A source is USABLE only when it parses to a non-empty array of plausible
 * addresses. Anything else (absent, unparseable, wrong shape, empty, or
 * containing a non-address entry) is treated as "no answer" so the other
 * source gets its turn — never as "nobody is invited" on its own.
 */
export function usableAllowlist(raw: string | null): string[] | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const emails = parsed.filter((e): e is string => typeof e === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim()));
  if (emails.length !== parsed.length) return null; // partial/malformed list is never half-trusted
  return emails.map((e) => e.trim().toLowerCase());
}

let ssm: SSMClient | null = null;
const ssmSource: AllowlistSource = async () => {
  ssm ??= new SSMClient({}); // region/credentials from the task role's environment
  try {
    const out = await ssm.send(new GetParameterCommand({ Name: invitedEmailsParamName() }));
    return out.Parameter?.Value ?? null;
  } catch {
    return null; // missing, denied, or unreachable → the legacy source gets its turn
  }
};

/** LEGACY, temporary: the `invited_emails` field still inside the runtime secret. */
const secretSource: AllowlistSource = async () => {
  try {
    return await getSecretProvider().get("invited_emails");
  } catch {
    return null;
  }
};

let primary: AllowlistSource = ssmSource;
let fallback: AllowlistSource = secretSource;

/** Test seam: swap the sources (never used outside node:test). */
export function injectAllowlistSourceForTests(p: AllowlistSource | null, f?: AllowlistSource | null): void {
  primary = p ?? ssmSource;
  fallback = f === undefined ? secretSource : (f ?? secretSource);
}

/**
 * The effective allowlist: the parameter when it is usable, else the legacy
 * secret field, else null (nobody invited). Returned as JSON so the caller's
 * comparison stays exactly as it was.
 */
export async function readAllowlistJson(): Promise<string | null> {
  const fromParam = usableAllowlist(await primary());
  if (fromParam) return JSON.stringify(fromParam);
  const fromSecret = usableAllowlist(await fallback());
  return fromSecret ? JSON.stringify(fromSecret) : null;
}
