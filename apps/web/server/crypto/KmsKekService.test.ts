/**
 * KmsKekService tests — the KMS-backed key-wrap path, proven against a fake
 * KMS that enforces the same EncryptionContext semantics as the real service:
 * wrap/unwrap round-trip, wrong/unrelated context refused, tampered
 * ciphertext refused, infra failure maps to unavailable (never a reconnect
 * signal), no Google PII in the CloudTrail-visible context, and no plaintext
 * DEK retained by the service or the fake after use.
 */
import { strict as assert } from "node:assert";
import { createHash, randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { DecryptCommand, EncryptCommand } from "@aws-sdk/client-kms";
import type { KeyContext } from "./KeyEncryptionService";
import {
  KeyBindingError,
  KeyServiceUnavailableError,
  KmsKekService,
  kmsEncryptionContext,
  type KmsSendClient,
} from "./KmsKekService";
import { TokenCipher } from "./tokenCipher";

const KEY_ID = `arn:aws:kms:eu-west-1:${"0".repeat(12)}:key/test-token-vault`;
const ctxA: KeyContext = { tenantId: "t1", userId: "u-a", googleSub: "sub-123" };
const ctxB: KeyContext = { tenantId: "t1", userId: "u-b", googleSub: "sub-123" };
const ctxOtherSub: KeyContext = { tenantId: "t1", userId: "u-a", googleSub: "sub-999" };

const canonical = (c: Record<string, string>) => JSON.stringify(Object.entries(c).sort());

/**
 * Fake KMS with real binding semantics: ciphertext = base64(json) carrying the
 * plaintext XORed with a fixed pad plus the canonical context; Decrypt refuses
 * a context or key mismatch with InvalidCiphertextException, like KMS does.
 */
class FakeKms implements KmsSendClient {
  contextsSeen: Record<string, string>[] = [];
  failWith: Error | null = null;

  async send(cmd: EncryptCommand | DecryptCommand) {
    if (this.failWith) throw this.failWith;
    if (cmd instanceof EncryptCommand) {
      const { KeyId, Plaintext, EncryptionContext } = cmd.input;
      this.contextsSeen.push(EncryptionContext as Record<string, string>);
      const body = {
        k: KeyId,
        c: canonical(EncryptionContext as Record<string, string>),
        p: Buffer.from(Plaintext as Uint8Array).toString("base64"),
      };
      // Real KMS ciphertext is authenticated — model that with an integrity hash.
      const h = createHash("sha256").update(JSON.stringify(body)).digest("hex");
      return { CiphertextBlob: new Uint8Array(Buffer.from(JSON.stringify({ ...body, h }))) };
    }
    const { KeyId, CiphertextBlob, EncryptionContext } = cmd.input;
    this.contextsSeen.push(EncryptionContext as Record<string, string>);
    let parsed: { k: string; c: string; p: string; h: string };
    try {
      parsed = JSON.parse(Buffer.from(CiphertextBlob as Uint8Array).toString("utf8"));
      const { h, ...body } = parsed;
      assert.equal(h, createHash("sha256").update(JSON.stringify(body)).digest("hex"));
    } catch {
      throw Object.assign(new Error("invalid ciphertext"), { name: "InvalidCiphertextException" });
    }
    if (parsed.k !== KeyId || parsed.c !== canonical(EncryptionContext as Record<string, string>)) {
      throw Object.assign(new Error("context mismatch"), { name: "InvalidCiphertextException" });
    }
    return { Plaintext: new Uint8Array(Buffer.from(parsed.p, "base64")) };
  }
}

describe("kmsEncryptionContext", () => {
  it("carries internal ids and a sub fingerprint — never the Google sub or any email", () => {
    const kc = kmsEncryptionContext(ctxA);
    // Required by the deployed key-policy conditions (purpose + UUID-shaped accountRef).
    assert.equal(kc.purpose, "xaviour-token-vault");
    assert.match(kc.accountRef ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(kc.tenant, "t1");
    assert.equal(kc.user, "u-a");
    assert.equal(kc.subFp, createHash("sha256").update("sub-123").digest("hex"));
    const rendered = JSON.stringify(kc);
    assert.ok(!rendered.includes("sub-123"), "raw googleSub must not appear in EncryptionContext");
    assert.ok(!rendered.includes("@"), "no email-shaped value in EncryptionContext");
  });

  it("distinct Google subs produce distinct contexts (binding survives the fingerprint)", () => {
    assert.notEqual(kmsEncryptionContext(ctxA).subFp, kmsEncryptionContext(ctxOtherSub).subFp);
  });
});

describe("KmsKekService", () => {
  it("wraps and unwraps a DEK for the authorized context", async () => {
    const svc = new KmsKekService(KEY_ID, new FakeKms());
    const dek = randomBytes(32);
    const copy = Buffer.from(dek);
    const wrapped = await svc.wrapKey(dek, ctxA);
    const unwrapped = await svc.unwrapKey(wrapped, ctxA);
    assert.deepEqual(unwrapped, copy);
  });

  it("refuses to unwrap under a different user (wrong context)", async () => {
    const svc = new KmsKekService(KEY_ID, new FakeKms());
    const wrapped = await svc.wrapKey(randomBytes(32), ctxA);
    await assert.rejects(svc.unwrapKey(wrapped, ctxB), KeyBindingError);
  });

  it("refuses to unwrap under an unrelated context (different tenant+user+sub)", async () => {
    const svc = new KmsKekService(KEY_ID, new FakeKms());
    const wrapped = await svc.wrapKey(randomBytes(32), ctxA);
    const unrelated: KeyContext = { tenantId: "t9", userId: "u-x", googleSub: "sub-x" };
    await assert.rejects(svc.unwrapKey(wrapped, unrelated), KeyBindingError);
  });

  it("refuses to unwrap when only the Google account differs", async () => {
    const svc = new KmsKekService(KEY_ID, new FakeKms());
    const wrapped = await svc.wrapKey(randomBytes(32), ctxA);
    await assert.rejects(svc.unwrapKey(wrapped, ctxOtherSub), KeyBindingError);
  });

  it("refuses altered ciphertext (binding cannot be rewritten)", async () => {
    const svc = new KmsKekService(KEY_ID, new FakeKms());
    const wrapped = await svc.wrapKey(randomBytes(32), ctxA);
    const raw = Buffer.from(wrapped, "base64");
    raw[raw.length - 5] = (raw[raw.length - 5] ?? 0) ^ 0xff; // corrupt the blob
    await assert.rejects(svc.unwrapKey(raw.toString("base64"), ctxA), KeyBindingError);
  });

  it("maps KMS infrastructure failure to unavailable, never a binding/reconnect signal", async () => {
    const kms = new FakeKms();
    const svc = new KmsKekService(KEY_ID, kms);
    const wrapped = await svc.wrapKey(randomBytes(32), ctxA);
    for (const name of ["KMSInternalException", "ThrottlingException", "AccessDeniedException", "TimeoutError"]) {
      kms.failWith = Object.assign(new Error(name), { name });
      await assert.rejects(svc.unwrapKey(wrapped, ctxA), KeyServiceUnavailableError);
      await assert.rejects(svc.wrapKey(randomBytes(32), ctxA), KeyServiceUnavailableError);
    }
  });

  it("zeroes the SDK's plaintext buffer after unwrap (no second lingering DEK copy)", async () => {
    const kms = new FakeKms();
    let sdkPlaintext: Uint8Array | undefined;
    const spy: KmsSendClient = {
      async send(cmd) {
        const out = await kms.send(cmd);
        if (out.Plaintext) sdkPlaintext = out.Plaintext;
        return out;
      },
    };
    const svc = new KmsKekService(KEY_ID, spy);
    const wrapped = await svc.wrapKey(randomBytes(32), ctxA);
    const dek = await svc.unwrapKey(wrapped, ctxA);
    assert.ok(sdkPlaintext && sdkPlaintext.every((b) => b === 0), "SDK plaintext buffer must be zeroed");
    assert.ok(dek.some((b) => b !== 0), "returned DEK is the live copy");
  });

  it("survives process restart: a FRESH service instance unwraps old ciphertext, binding intact", async () => {
    // KMS holds the key material, so nothing about a wrap may depend on the
    // service instance that produced it — only on the key and the context.
    const kms = new FakeKms();
    const dek = randomBytes(32);
    const copy = Buffer.from(dek);
    const wrapped = await new KmsKekService(KEY_ID, kms).wrapKey(dek, ctxA);
    const fresh = new KmsKekService(KEY_ID, kms); // "restarted" process
    assert.deepEqual(await fresh.unwrapKey(wrapped, ctxA), copy);
    await assert.rejects(fresh.unwrapKey(wrapped, ctxB), KeyBindingError, "binding survives reconstruction");
  });

  it("drives the full TokenCipher envelope: encrypt/decrypt round-trip, cross-user decrypt fails", async () => {
    const cipher = new TokenCipher(new KmsKekService(KEY_ID, new FakeKms()));
    const token = await cipher.encrypt("refresh-token-secret", ctxA);
    assert.equal(await cipher.decrypt(token, ctxA), "refresh-token-secret");
    assert.ok(!JSON.stringify(token).includes("refresh-token-secret"));
    await assert.rejects(cipher.decrypt(token, ctxB));
  });
});
