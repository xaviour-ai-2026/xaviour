/**
 * Key-encryption boundary for the token vault's envelope encryption.
 *
 * A KeyEncryptionService wraps/unwraps per-row data keys (DEKs) under a
 * key-encryption key (KEK) it alone holds, binding every operation to an
 * owner context — the same contract as AWS KMS Encrypt/Decrypt with
 * EncryptionContext. Phase 5 swaps LocalKekService for a KMS-backed
 * implementation without touching OAuth or vault logic.
 *
 * Context binding: wrap and unwrap take {tenantId, userId, googleSub}; a
 * ciphertext wrapped for one context can never be unwrapped under another
 * (enforced here via AES-256-GCM AAD; in KMS via EncryptionContext).
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** Owner context every wrapped key is cryptographically bound to. */
export interface KeyContext {
  tenantId: string;
  userId: string;
  googleSub: string;
}

export interface KeyEncryptionService {
  /** Wrap a raw 32-byte DEK for this context. Returns opaque base64. */
  wrapKey(dek: Buffer, ctx: KeyContext): Promise<string>;
  /** Unwrap; throws if the ciphertext was not wrapped for exactly this context. */
  unwrapKey(wrapped: string, ctx: KeyContext): Promise<Buffer>;
  /** Version of the KEK used for new wraps (for lazy re-wrap on rotation). */
  keyVersion(): number;
}

/** Canonical, unambiguous serialization of the context used as GCM AAD. */
export function contextAad(ctx: KeyContext): Buffer {
  return Buffer.from(
    JSON.stringify({ t: ctx.tenantId, u: ctx.userId, g: ctx.googleSub }),
    "utf8",
  );
}

const IV_LEN = 12; // GCM standard nonce size
const TAG_LEN = 16;

/**
 * Local KEK implementation: AES-256-GCM with the KEK held in memory only
 * (injected from 1Password at construction — never from files or the DB).
 * Wire format: base64(iv | tag | ciphertext).
 */
export class LocalKekService implements KeyEncryptionService {
  private readonly kek: Buffer;
  private readonly version: number;

  /** kekMaterial: ≥32 bytes of secret material (base64 or utf8 passphrase-derived upstream). */
  constructor(kek: Buffer, version = 1) {
    if (kek.length !== 32) throw new Error("KEK must be exactly 32 bytes.");
    this.kek = kek;
    this.version = version;
  }

  async wrapKey(dek: Buffer, ctx: KeyContext): Promise<string> {
    const iv = randomBytes(IV_LEN);
    const cipher = createCipheriv("aes-256-gcm", this.kek, iv);
    cipher.setAAD(contextAad(ctx));
    const enc = Buffer.concat([cipher.update(dek), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString("base64");
  }

  async unwrapKey(wrapped: string, ctx: KeyContext): Promise<Buffer> {
    const raw = Buffer.from(wrapped, "base64");
    const iv = raw.subarray(0, IV_LEN);
    const tag = raw.subarray(IV_LEN, IV_LEN + TAG_LEN);
    const data = raw.subarray(IV_LEN + TAG_LEN);
    // authTagLength pins the accepted tag to the full 16 bytes we produce (CWE-310 / Semgrep gcm-no-tag-length).
    const decipher = createDecipheriv("aes-256-gcm", this.kek, iv, { authTagLength: TAG_LEN });
    decipher.setAAD(contextAad(ctx));
    decipher.setAuthTag(tag);
    // GCM tag verification makes a wrong-context unwrap throw, not garble.
    return Buffer.concat([decipher.update(data), decipher.final()]);
  }

  keyVersion(): number {
    return this.version;
  }
}
