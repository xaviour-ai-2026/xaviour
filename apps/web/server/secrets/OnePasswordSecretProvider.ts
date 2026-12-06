/**
 * SecretProvider backed by the 1Password CLI (`op`). Local-dev only.
 * Values are read via `op read` and written via `op item edit` — they stay in
 * 1Password + process memory, never in files or logs.
 *
 * WHERE things live in 1Password (account, vault, item names) is the operator's
 * own layout, so none of it is in source: every name comes from an XAVIOUR_OP_*
 * environment variable. XAVIOUR_OP_ACCOUNT and XAVIOUR_OP_VAULT are required to
 * use this provider at all; a logical key whose item variable is unset simply
 * has no value (get() returns null), the same as a missing item.
 *
 * OAuth client credentials are per-environment LOGIN items (client_id lives in
 * "username", client_secret in "password"):
 *   development → XAVIOUR_OP_GOOGLE_DEV_ITEM
 *   production  → XAVIOUR_OP_GOOGLE_PROD_ITEM
 * The production item is never read while XAVIOUR_ENV=development — selection
 * happens here, so no other module can accidentally load prod credentials.
 *
 * The token-vault KEK is its own item (XAVIOUR_OP_KEK_ITEM, field "credential")
 * — item NAMES are config; values never leave op/memory.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { SecretKey, SecretProvider } from "./SecretProvider";

const execFileAsync = promisify(execFile);

/** Reads one layout name from the environment; unset or blank means "not configured". */
function opName(variable: string): string | null {
  return process.env[variable]?.trim() || null;
}

const OP_TARGET_HELP =
  "The 1Password secret provider needs XAVIOUR_OP_ACCOUNT and XAVIOUR_OP_VAULT (and an XAVIOUR_OP_*_ITEM per secret). " +
  "Set them, or choose another store with XAVIOUR_SECRETS=env or XAVIOUR_SECRETS=aws.";
let warnedNoTarget = false;

/** The account and vault every call needs, or null when the layout is not configured. */
function opTarget(): { account: string; vault: string } | null {
  const account = opName("XAVIOUR_OP_ACCOUNT");
  const vault = opName("XAVIOUR_OP_VAULT");
  return account && vault ? { account, vault } : null;
}

// Field names are 1Password's own (a LOGIN item keeps its secret in `password`,
// an API-credential item in `credential`), so they keep defaults; item NAMES do not.
const OP_KEK_FIELD = process.env.XAVIOUR_OP_KEK_FIELD ?? "credential";
const OP_ANTHROPIC_FIELD = process.env.XAVIOUR_OP_ANTHROPIC_FIELD ?? "credential";
// The OpenAI item is a LOGIN (like the Google OAuth ones), so the key lives in
// `password`; there is no `credential` field on a LOGIN item.
const OP_OPENAI_FIELD = process.env.XAVIOUR_OP_OPENAI_FIELD ?? "password";
// The reference scheme `op read` expects, assembled here so no ready-made reference sits in source.
const OP_SCHEME = ["op:", "", ""].join("/");

/** The Google OAuth item for the CURRENT environment — prod only when explicitly set. */
function googleItem(): string | null {
  return (process.env.XAVIOUR_ENV ?? "development") === "production"
    ? opName("XAVIOUR_OP_GOOGLE_PROD_ITEM")
    : opName("XAVIOUR_OP_GOOGLE_DEV_ITEM");
}

/** Logical key → { item, field }. Resolved per call so XAVIOUR_ENV is honored. */
function locate(key: SecretKey): { item: string | null; field: string } {
  switch (key) {
    case "google_oauth_client_id":
      return { item: googleItem(), field: "username" };
    case "google_oauth_client_secret":
      return { item: googleItem(), field: "password" };
    case "token_kek":
      return { item: opName("XAVIOUR_OP_KEK_ITEM"), field: OP_KEK_FIELD };
    case "anthropic_api_key":
      return { item: opName("XAVIOUR_OP_ANTHROPIC_ITEM"), field: OP_ANTHROPIC_FIELD };
    case "openai_api_key":
      return { item: opName("XAVIOUR_OP_OPENAI_ITEM"), field: OP_OPENAI_FIELD };
    case "fish_api_key":
      return { item: opName("XAVIOUR_OP_FISH_ITEM"), field: "credential" };
    case "invited_emails":
      // Dev signs in via the dev provider; no local allowlist item exists.
      return { item: opName("XAVIOUR_OP_INVITED_ITEM"), field: "notesPlain" };
    case "access_password":
      return { item: opName("XAVIOUR_OP_ACCESS_ITEM"), field: "password" };
    case "token_signing_secret":
      // Development derives signing keys from the KEK instead (crypto/index.ts),
      // so this item usually does not exist locally — get() then returns null.
      return { item: opName("XAVIOUR_OP_SIGNING_ITEM"), field: "credential" };
  }
}

export class OnePasswordSecretProvider implements SecretProvider {
  // Per-process cache so we don't shell out on every request. Memory only.
  private cache = new Map<SecretKey, string>();

  async get(key: SecretKey): Promise<string | null> {
    const cached = this.cache.get(key);
    if (cached) return cached;
    const target = opTarget();
    if (!target) {
      // Same contract as a locked CLI (null, the caller surfaces it), but say why once: a silent null is hard to trace.
      if (!warnedNoTarget) { warnedNoTarget = true; console.warn(OP_TARGET_HELP); }
      return null;
    }
    const { account, vault } = target;
    const { item, field } = locate(key);
    if (!item) return null; // no item configured for this key: the secret does not exist here
    const ref = `${OP_SCHEME}${vault}/${item}/${field}`;
    try {
      const { stdout } = await execFileAsync(
        "op",
        ["read", ref, "--account", account],
        { timeout: 15_000 },
      );
      const value = stdout.trim();
      if (!value) return null;
      this.cache.set(key, value);
      return value;
    } catch {
      // Missing item/field or locked CLI — caller decides how to surface it.
      return null;
    }
  }

  async set(key: SecretKey, value: string): Promise<void> {
    // `op item edit` creates the field if absent. Field type "concealed" so
    // the value is masked in the 1Password UI.
    const target = opTarget();
    if (!target) throw new Error(OP_TARGET_HELP);
    const { account, vault } = target;
    const { item, field } = locate(key);
    if (!item) throw new Error(`No 1Password item is configured for "${key}" (set its XAVIOUR_OP_*_ITEM variable).`);
    await execFileAsync(
      "op",
      ["item", "edit", item, `${field}[concealed]=${value}`, "--vault", vault, "--account", account],
      { timeout: 15_000 },
    );
    this.cache.set(key, value);
  }
}
