/**
 * F-05: unexpected failures never echo internal detail to the client, while a
 * content-free record still reaches the server log.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { INTERNAL_ERROR_BODY, internalErrorBody, internalErrorResponse, logInternalError } from "./internalError";

describe("internal error responses", () => {
  it("returns a fixed body regardless of the underlying error", async () => {
    const secretish = new Error('connect ECONNREFUSED 10.0.0.5:5432 password="hunter2" at /app/server/db/index.ts:42');
    const res = internalErrorResponse("api/test", secretish);
    assert.equal(res.status, 500);
    const body = (await res.json()) as Record<string, string>;
    assert.deepEqual(body, INTERNAL_ERROR_BODY);
    assert.ok(!JSON.stringify(body).includes("ECONNREFUSED"));
    assert.ok(!JSON.stringify(body).includes("hunter2"));
    assert.ok(!JSON.stringify(body).includes("/app/"));
  });
  it("body helper is stable and content-free", () => {
    assert.deepEqual(internalErrorBody(), INTERNAL_ERROR_BODY);
    assert.ok(!("stack" in internalErrorBody()));
  });
  it("logs one line with the error class, truncated, and never throws on non-Error values", () => {
    const lines: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    try {
      logInternalError("api/x", new RangeError("x".repeat(500)));
      logInternalError("api/y", "plain string");
      logInternalError("api/z", undefined);
    } finally {
      console.error = orig;
    }
    assert.equal(lines.length, 3);
    assert.ok(lines[0]!.startsWith("[api/x] RangeError: "));
    assert.ok(lines[0]!.length < 440, "message is truncated (400-char cap)");
    assert.ok(lines[1]!.includes("plain string"));
  });
});
