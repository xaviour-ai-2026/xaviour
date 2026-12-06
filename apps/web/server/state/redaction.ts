/**
 * Persistence-boundary redaction for audit/ledger writes. Callers cannot
 * accidentally persist secrets or raw communications: values matching
 * credential patterns REJECT the whole write (a secret in an audit payload is
 * a bug that must surface, not be silently trimmed), forbidden keys are
 * DROPPED, and oversized strings (raw bodies, full prompts, complete AI
 * outputs) are TRUNCATED to metadata size. Applied inside the Postgres
 * repositories — there is no unredacted path to the audit store.
 */

export class RedactionError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "RedactionError";
  }
}

/** Keys that must never be persisted in product/audit state, whatever the value. */
const FORBIDDEN_KEYS = new Set([
  "refresh_token", "refreshtoken", "access_token", "accesstoken",
  "client_secret", "clientsecret", "authorization", "password", "kek",
  "encryptedrefreshtoken", "wrappeddek", "id_token", "idtoken",
  "api_key", "apikey", "credential", "bodytext", "body", "rawbody", "mime",
]);

/** Value shapes that indicate credentials regardless of the key they hide under. */
const SECRET_PATTERNS: RegExp[] = [
  /\bya29\.[\w.-]+/,            // Google access token
  /\b1\/\/[\w-]{20,}/,          // Google refresh token
  /GOCSPX-[\w-]+/,              // Google client secret
  /\bsk-ant-[\w-]{10,}/,        // Anthropic API key
  /\bAKIA[0-9A-Z]{16}\b/,       // AWS access key id
  /\beyJ[\w-]{20,}\.[\w-]{20,}\.[\w-]{10,}/, // JWT
];

/** Longest string allowed in persisted metadata — anything larger smells like content. */
const MAX_STRING = 600;

function scrubValue(v: unknown, path: string): unknown {
  if (typeof v === "string") {
    for (const re of SECRET_PATTERNS) {
      if (re.test(v)) throw new RedactionError(`Credential-shaped value refused at ${path}.`);
    }
    return v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}…[truncated ${v.length - MAX_STRING} chars]` : v;
  }
  if (Array.isArray(v)) return v.map((x, i) => scrubValue(x, `${path}[${i}]`));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k.toLowerCase().replace(/[^a-z]/g, ""))) continue; // dropped, never stored
      out[k] = scrubValue(val, `${path}.${k}`);
    }
    return out;
  }
  return v;
}

/**
 * Returns a deep-copied, redaction-safe version of `payload`.
 * Throws RedactionError when a credential-shaped value is present anywhere.
 */
export function redactForPersistence<T>(payload: T): T {
  return scrubValue(payload, "$") as T;
}
