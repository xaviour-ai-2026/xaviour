/**
 * Production KeyEncryptionService backed by AWS KMS.
 *
 * Same envelope model as LocalKekService: the caller generates the 32-byte
 * DEK; this service only wraps it (KMS Encrypt) and unwraps it (KMS Decrypt)
 * under the token-vault CMK, bound to the owner via KMS EncryptionContext.
 *
 * Privacy: EncryptionContext is logged verbatim in CloudTrail, so it carries
 * ONLY internal ids plus a SHA-256 fingerprint of the Google sub — never the
 * sub, email, or any other Google PII. The fingerprint preserves the contract
 * that a key wrapped for one Google account cannot be unwrapped for another.
 *
 * Failure taxonomy: a context mismatch or tampered ciphertext throws
 * KeyBindingError (fail closed, same as a GCM auth failure locally); every
 * other KMS failure (throttle, outage, IAM, network) throws
 * KeyServiceUnavailableError so callers surface "temporarily unavailable" —
 * NEVER reconnect-required, which is reserved for revoked Google credentials.
 *
 * Nothing here logs or persists key material; plaintext DEKs live only in the
 * request/response buffers, and the response copy is zeroed after use.
 */
import { createHash } from "node:crypto";
import {
  DecryptCommand,
  EncryptCommand,
  KMSClient,
} from "@aws-sdk/client-kms";
import type { KeyContext, KeyEncryptionService } from "./KeyEncryptionService";

/** KMS could not serve the request — infrastructure problem, retry later. */
export class KeyServiceUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Key service temporarily unavailable.");
    this.name = "KeyServiceUnavailableError";
    this.cause = cause;
  }
}

/** Ciphertext was not wrapped for this owner context (or was tampered with). */
export class KeyBindingError extends Error {
  constructor() {
    super("Wrapped key does not match this owner context.");
    this.name = "KeyBindingError";
  }
}

/** KMS error names that mean "wrong context / tampered", not "KMS is down". */
const BINDING_ERROR_NAMES = new Set([
  "InvalidCiphertextException",
  "IncorrectKeyException",
]);

/**
 * The CloudTrail-visible owner binding. Internal ids only; the Google sub is
 * reduced to a one-way fingerprint so account binding survives without PII.
 *
 * `purpose` and UUID-shaped `accountRef` are REQUIRED by the deployed key
 * policy (AppTaskRoleTokenVaultUseOnly conditions) — accountRef is a
 * deterministic UUID-formatted digest of the full owner context, so it both
 * satisfies the policy's UUID shape and binds tenant+user+account in one
 * value. The remaining pairs make CloudTrail entries attributable.
 */
export function kmsEncryptionContext(ctx: KeyContext): Record<string, string> {
  const subFp = createHash("sha256").update(ctx.googleSub, "utf8").digest("hex");
  const ref = createHash("sha256")
    .update(`${ctx.tenantId}\n${ctx.userId}\n${subFp}`, "utf8")
    .digest("hex");
  const accountRef = `${ref.slice(0, 8)}-${ref.slice(8, 12)}-${ref.slice(12, 16)}-${ref.slice(16, 20)}-${ref.slice(20, 32)}`;
  return {
    purpose: "xaviour-token-vault",
    accountRef,
    tenant: ctx.tenantId,
    user: ctx.userId,
    subFp,
  };
}

/** The subset of KMSClient this service uses — the seam for tests. */
export interface KmsSendClient {
  send(command: EncryptCommand | DecryptCommand): Promise<{
    CiphertextBlob?: Uint8Array;
    Plaintext?: Uint8Array;
  }>;
}

export class KmsKekService implements KeyEncryptionService {
  private readonly client: KmsSendClient;
  private readonly keyId: string;
  private readonly version: number;

  constructor(keyId: string, client?: KmsSendClient, version = 1) {
    if (!keyId) throw new Error("KmsKekService requires a KMS key id/ARN.");
    this.keyId = keyId;
    // Region/credentials come from the task role's standard AWS environment.
    this.client = client ?? new KMSClient({});
    this.version = version;
  }

  async wrapKey(dek: Buffer, ctx: KeyContext): Promise<string> {
    if (dek.length !== 32) throw new Error("DEK must be exactly 32 bytes.");
    let out;
    try {
      out = await this.client.send(
        new EncryptCommand({
          KeyId: this.keyId,
          Plaintext: dek,
          EncryptionContext: kmsEncryptionContext(ctx),
        }),
      );
    } catch (e) {
      throw new KeyServiceUnavailableError(e);
    }
    if (!out.CiphertextBlob) throw new KeyServiceUnavailableError();
    return Buffer.from(out.CiphertextBlob).toString("base64");
  }

  async unwrapKey(wrapped: string, ctx: KeyContext): Promise<Buffer> {
    let out;
    try {
      out = await this.client.send(
        new DecryptCommand({
          // Pinning KeyId refuses ciphertexts from any other key.
          KeyId: this.keyId,
          CiphertextBlob: Buffer.from(wrapped, "base64"),
          EncryptionContext: kmsEncryptionContext(ctx),
        }),
      );
    } catch (e) {
      const name = (e as Error)?.name ?? "";
      if (BINDING_ERROR_NAMES.has(name)) throw new KeyBindingError();
      throw new KeyServiceUnavailableError(e);
    }
    if (!out.Plaintext) throw new KeyServiceUnavailableError();
    // Copy then zero the SDK's buffer — one fewer lingering plaintext copy.
    const dek = Buffer.from(out.Plaintext);
    if (out.Plaintext instanceof Uint8Array) out.Plaintext.fill(0);
    return dek;
  }

  keyVersion(): number {
    return this.version;
  }
}
