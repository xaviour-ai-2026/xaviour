/**
 * Persistence-boundary redaction tests: secrets can never be written to the
 * audit/product stores, raw content is truncated to metadata size, forbidden
 * keys are dropped, and allowed metadata passes through intact.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { RedactionError, redactForPersistence } from "./redaction";

describe("audit redaction boundary", () => {
  it("a Google refresh-token value anywhere in the payload rejects the write", () => {
    assert.throws(
      () => redactForPersistence({ note: "token was 1//0gAbCdEfGhIjKlMnOpQrStUvWxYz123456" }),
      RedactionError,
    );
  });

  it("an OAuth client secret value rejects the write", () => {
    assert.throws(() => redactForPersistence({ detail: "secret GOCSPX-abc123def456" }), RedactionError);
    assert.throws(() => redactForPersistence(["ya29.a0AbCdEfGhIjKl-mNoPqR"]), RedactionError);
  });

  it("forbidden keys are dropped even with innocuous values", () => {
    const out = redactForPersistence({
      auditId: "a1",
      refresh_token: "whatever",
      clientSecret: "x",
      bodyText: "Dear Alice, here is the whole email…",
      action: "archiveReference",
    } as Record<string, unknown>);
    assert.deepEqual(Object.keys(out), ["auditId", "action"]);
  });

  it("raw-email-sized strings are truncated to metadata size", () => {
    const body = "long email body ".repeat(200); // ~3200 chars
    const out = redactForPersistence({ note: body }) as { note: string };
    assert.ok(out.note.length < 700);
    assert.ok(out.note.includes("[truncated"));
  });

  it("allowed metadata passes through unchanged", () => {
    const entry = {
      auditId: "audit-1",
      action: "quarantineSafeNoise",
      requestedBy: "user",
      userConfirmed: true,
      requestedIds: ["m1", "m2"],
      executedIds: ["m1"],
      skippedIds: [{ id: "m2", reason: "left inbox" }],
      labelId: "Label_12",
      reversible: true,
      note: "2 requested, 1 executed",
    };
    assert.deepEqual(redactForPersistence(entry), entry);
  });
});
