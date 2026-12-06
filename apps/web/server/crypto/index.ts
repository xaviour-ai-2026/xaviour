/**
 * Crypto wiring — the only place key material is loaded.
 * The 32-byte KEK comes from the SecretProvider (1Password) as base64;
 * signing keys for OAuth state / dev-session cookies are derived from it
 * with HKDF so localhost needs exactly ONE secret. Nothing here logs or
 * persists key material.
 */
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { getSecretProvider, usesAwsSecrets } from "../secrets";
import { LocalKekService, type KeyEncryptionService } from "./KeyEncryptionService";
import { KmsKekService } from "./KmsKekService";
import { TokenCipher } from "./tokenCipher";

let kekBytes: Buffer | null = null;
let service: KeyEncryptionService | null = null;
let cipher: TokenCipher | null = null;

/** Test seam: inject raw KEK material instead of reading 1Password. */
export function injectKekForTests(kek: Buffer): void {
  kekBytes = kek;
  service = new LocalKekService(kek);
  cipher = new TokenCipher(service);
  signingMaterial = null; // re-derive from the newly injected KEK
}

/**
 * Mock-data development (NEXT_PUBLIC_DATA_SOURCE=mock, never production, never AWS secrets): the Playwright smokes run
 * with no 1Password session. The KEK then guards nothing real (no Google token is ever stored in mock mode), so a random
 * per-process key is enough and is forgotten when the process ends. It is never written anywhere.
 */
const ephemeralMockKek = (): Buffer | null => {
  if (process.env.NODE_ENV === "production" || usesAwsSecrets() || process.env.NEXT_PUBLIC_DATA_SOURCE !== "mock") return null;
  // One key per PROCESS: next dev keeps a module copy per route bundle, so a module-level value would differ between the
  // route that mints a dev session and the page that verifies it.
  const g = globalThis as typeof globalThis & { __xaviourMockKek?: Buffer };
  return (g.__xaviourMockKek ??= randomBytes(32));
};

async function loadKek(): Promise<Buffer> {
  if (kekBytes) return kekBytes;
  const b64 = (await getSecretProvider().get("token_kek").catch(() => null)) ?? (ephemeralMockKek()?.toString("base64") ?? null);
  if (!b64) {
    throw new Error(
      "Token KEK missing — provide token_kek through the secret provider (1Password: the item named by " +
        "XAVIOUR_OP_KEK_ITEM, field: credential) holding base64 of 32 random bytes.",
    );
  }
  const raw = Buffer.from(b64, "base64");
  if (raw.length !== 32) throw new Error("token_kek must decode to exactly 32 bytes.");
  kekBytes = raw;
  return raw;
}

export async function getKeyService(): Promise<KeyEncryptionService> {
  if (!service) {
    // Production: XAVIOUR_KMS_KEY_ID selects the KMS-backed service (task-role
    // credentials, no local KEK). Development stays on 1Password unchanged.
    const kmsKeyId = process.env.XAVIOUR_KMS_KEY_ID;
    if (!kmsKeyId && usesAwsSecrets()) {
      // Fail closed: an AWS-configured task without the KMS key must never
      // silently downgrade to a software KEK with no per-user KMS binding.
      throw new Error("XAVIOUR_SECRETS=aws requires XAVIOUR_KMS_KEY_ID — refusing a local-KEK fallback in production.");
    }
    service = kmsKeyId ? new KmsKekService(kmsKeyId) : new LocalKekService(await loadKek());
  }
  return service;
}

export async function getTokenCipher(): Promise<TokenCipher> {
  if (!cipher) cipher = new TokenCipher(await getKeyService());
  return cipher;
}

let signingMaterial: Buffer | null = null;

/**
 * The root signing material — a SEPARATE security domain from the token vault.
 *
 * Production (XAVIOUR_SECRETS=aws): the dedicated high-entropy
 * `token_signing_secret` from Secrets Manager, REQUIRED — there is no fallback
 * to the KEK, to 1Password, or to anything derivable from the KMS key, so a
 * signing-material compromise never touches refresh-token encryption and a
 * misconfigured task fails at startup instead of signing with the wrong root.
 * Development: derived from the single local KEK, unchanged, so localhost
 * still needs exactly ONE secret.
 */
async function loadSigningMaterial(): Promise<Buffer> {
  if (signingMaterial) return signingMaterial;
  if (usesAwsSecrets()) {
    const b64 = await getSecretProvider().get("token_signing_secret");
    if (!b64) {
      throw new Error(
        "token_signing_secret missing from the app runtime secret — production signing " +
          "material is required and never falls back to development sources.",
      );
    }
    const raw = Buffer.from(b64, "base64");
    if (raw.length < 32) throw new Error("token_signing_secret must decode to at least 32 bytes.");
    signingMaterial = raw;
  } else {
    signingMaterial = await loadKek();
  }
  return signingMaterial;
}

/** Deterministic per-purpose HMAC key derived from the signing root (never the root itself). */
export async function deriveSigningKey(
  purpose:
    | "oauth-state"
    | "dev-session"
    | "mobile-session"
    | "prod-session"
    | "invite"
    | "access-gate"
    // PKCE transaction cookies (stateless OAuth txns — one purpose per flow,
    // so a sign-in txn can never pass as a connect txn or vice versa).
    | "signin-txn"
    | "connect-txn"
    // Opaque mobile Situation ids (keyed so a token cannot be reversed to a Gmail id offline).
    | "situation-id",
): Promise<Buffer> {
  const material = await loadSigningMaterial();
  return Buffer.from(hkdfSync("sha256", material, Buffer.alloc(0), `xaviour/${purpose}/v1`, 32));
}

const b64url = (b: Buffer) => b.toString("base64url");

/** payload.b64url + "." + hmac — compact signed token for state/session cookies. */
export function signPayload(payload: object, key: Buffer): string {
  const body = b64url(Buffer.from(JSON.stringify(payload), "utf8"));
  const mac = b64url(createHmac("sha256", key).update(body).digest());
  return `${body}.${mac}`;
}

/** Verifies signature (constant-time) and returns the payload, or null. */
export function verifyPayload<T>(token: string, key: Buffer): T | null {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const mac = Buffer.from(token.slice(dot + 1), "base64url");
  const expected = createHmac("sha256", key).update(body).digest();
  if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}
