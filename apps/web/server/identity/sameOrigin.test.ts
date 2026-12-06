/**
 * Same-origin guard tests: our own pages pass, a forged external Origin is
 * refused, an opaque `null` Origin is refused, a missing Origin is accepted
 * only when fetch metadata does not contradict it, and the guard never touches
 * the OAuth callback (a GET navigation) — that route simply does not call it.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { checkSameOrigin, expectedOrigin, rejectCrossOrigin } from "./sameOrigin";

const APP = "https://app.xaviour.ai";

describe("expectedOrigin", () => {
  it("uses the configured base URL, never the request Host, when configured", () => {
    assert.equal(expectedOrigin("https://evil.example/api/x", "https://app.xaviour.ai/"), APP);
  });
  it("falls back to the request origin only when no base URL is configured (dev)", () => {
    assert.equal(expectedOrigin("http://localhost:3000/api/x", undefined), "http://localhost:3000");
  });
});

describe("checkSameOrigin", () => {
  it("allows a request from our own origin", () => {
    assert.deepEqual(checkSameOrigin(new Headers({ origin: APP }), APP), { ok: true });
  });
  it("refuses a forged external Origin", () => {
    assert.deepEqual(checkSameOrigin(new Headers({ origin: "https://evil.example" }), APP), {
      ok: false,
      reason: "foreign_origin",
    });
  });
  it("refuses a look-alike origin (different scheme or subdomain)", () => {
    assert.equal(checkSameOrigin(new Headers({ origin: "http://app.xaviour.ai" }), APP).ok, false);
    assert.equal(checkSameOrigin(new Headers({ origin: "https://app.xaviour.ai.evil.example" }), APP).ok, false);
  });
  it("refuses an opaque `null` Origin", () => {
    assert.deepEqual(checkSameOrigin(new Headers({ origin: "null" }), APP), { ok: false, reason: "null_origin" });
  });
  it("refuses a malformed Origin", () => {
    assert.equal(checkSameOrigin(new Headers({ origin: "not a url" }), APP).ok, false);
  });
  it("accepts a missing Origin with no fetch metadata (non-browser client; session check still applies)", () => {
    assert.deepEqual(checkSameOrigin(new Headers(), APP), { ok: true });
  });
  it("accepts a missing Origin when fetch metadata says same-origin or none", () => {
    assert.equal(checkSameOrigin(new Headers({ "sec-fetch-site": "same-origin" }), APP).ok, true);
    assert.equal(checkSameOrigin(new Headers({ "sec-fetch-site": "none" }), APP).ok, true);
  });
  it("refuses a missing Origin when fetch metadata says cross-site or same-site", () => {
    assert.deepEqual(checkSameOrigin(new Headers({ "sec-fetch-site": "cross-site" }), APP), {
      ok: false,
      reason: "cross_site",
    });
    assert.equal(checkSameOrigin(new Headers({ "sec-fetch-site": "same-site" }), APP).ok, false);
  });
});

describe("rejectCrossOrigin (route guard)", () => {
  const withBase = <T>(fn: () => T): T => {
    const prev = process.env.XAVIOUR_APP_BASE_URL;
    process.env.XAVIOUR_APP_BASE_URL = APP;
    try {
      return fn();
    } finally {
      if (prev === undefined) delete process.env.XAVIOUR_APP_BASE_URL;
      else process.env.XAVIOUR_APP_BASE_URL = prev;
    }
  };

  it("returns null (proceed) for a same-origin POST", () => {
    withBase(() => {
      const req = new Request(`${APP}/api/auth/google/disconnect`, { method: "POST", headers: { origin: APP } });
      assert.equal(rejectCrossOrigin(req), null);
    });
  });
  it("returns 403 for a cross-site POST, before any handler logic", async () => {
    await withBase(async () => {
      const req = new Request(`${APP}/api/auth/google/disconnect`, {
        method: "POST",
        headers: { origin: "https://evil.example", cookie: "xav_session=stolen" },
      });
      const res = rejectCrossOrigin(req);
      assert.ok(res);
      assert.equal(res.status, 403);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, "Cross-origin request refused.");
    });
  });
  it("is unaffected by a spoofed Host header when the base URL is configured", () => {
    withBase(() => {
      const req = new Request("https://evil.example/api/actions/propose", { method: "POST", headers: { origin: APP } });
      assert.equal(rejectCrossOrigin(req), null);
    });
  });
});
