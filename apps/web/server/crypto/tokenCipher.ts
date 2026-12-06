/**
 * TokenCipher — envelope encryption for refresh tokens.
 *
 * Per row: fresh random 32-byte DEK → AES-256-GCM over the token with the
 * owner context as AAD → DEK wrapped by the KeyEncryptionService under the
 * SAME context. Both layers therefore fail closed on any tenant/user/account
 * mismatch. Plaintext DEKs and tokens exist in memory only.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { contextAad, type KeyContext, type KeyEncryptionService } from "./KeyEncryptionService";

export interface EncryptedToken {
  /** base64(iv | tag | ciphertext) of the refresh token. */
  ciphertext: string;
  /** DEK wrapped by the KeyEncryptionService (opaque base64). */
  wrappedDek: string;
  /** KEK version that wrapped the DEK — for lazy re-wrap on rotation. */
  keyVersion: number;
}

const IV_LEN = 12;
const TAG_LEN = 16;

export class TokenCipher {
  private readonly keys: KeyEncryptionService;

  constructor(keys: KeyEncryptionService) {
    this.keys = keys;
  }

  async encrypt(plaintext: string, ctx: KeyContext): Promise<EncryptedToken> {
    const dek = randomBytes(32);
    try {
      const iv = randomBytes(IV_LEN);
      const cipher = createCipheriv("aes-256-gcm", dek, iv);
      cipher.setAAD(contextAad(ctx));
      const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return {
        ciphertext: Buffer.concat([iv, cipher.getAuthTag(), enc]).toString("base64"),
        wrappedDek: await this.keys.wrapKey(dek, ctx),
        keyVersion: this.keys.keyVersion(),
      };
    } finally {
      dek.fill(0); // best-effort scrub of the plaintext key
    }
  }

  /** Throws on any context mismatch (wrong tenant/user/account) or tampering. */
  async decrypt(token: EncryptedToken, ctx: KeyContext): Promise<string> {
    const dek = await this.keys.unwrapKey(token.wrappedDek, ctx);
    try {
      const raw = Buffer.from(token.ciphertext, "base64");
      // authTagLength pins the accepted tag to the full 16 bytes we produce (CWE-310 / Semgrep gcm-no-tag-length).
      const decipher = createDecipheriv("aes-256-gcm", dek, raw.subarray(0, IV_LEN), { authTagLength: TAG_LEN });
      decipher.setAAD(contextAad(ctx));
      decipher.setAuthTag(raw.subarray(IV_LEN, IV_LEN + TAG_LEN));
      return Buffer.concat([
        decipher.update(raw.subarray(IV_LEN + TAG_LEN)),
        decipher.final(),
      ]).toString("utf8");
    } finally {
      dek.fill(0);
    }
  }
}
