/**
 * Local development identity (2026-09-07). The dev provider accepts BOTH the deterministic
 * dev-user cookie and a real Google sign-in cookie, so "Continue with Google" no longer loops
 * on localhost. What must stay true: every accepted cookie is fully verified, a tampered or
 * cross-purpose one is refused, and production is unaffected — it never constructs this
 * provider and keeps refusing the dev cookie outright.
 * Run: pnpm test:devsession
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";
import { injectKekForTests } from "../crypto";
import { DEV_SESSION_COOKIE, getSessionProvider, mintDevSessionCookie } from "./index";
import { PROD_SESSION_COOKIE, ProdSessionProvider, SESSION_TTL_SECONDS, mintInviteToken, mintProdSessionCookie } from "./prodSession";

before(() => injectKekForTests(randomBytes(32)));

/** The provider NODE_ENV!=production yields. The module caches it, so this is the one under test. */
const dev = getSessionProvider();

describe("dev session provider accepts both cookies", () => {
  it("the existing dev-user cookie still authenticates — the /api/auth/dev-session path is unchanged", async () => {
    const cookie = await mintDevSessionCookie("a");
    const user = await dev.fromCookieHeader(`${DEV_SESSION_COOKIE}=${cookie}`);
    assert.equal(user?.userId, "dev-user-a");
    assert.equal(user?.tenantId, "dev-tenant-1");
    assert.ok(user?.sessionId);
  });

  it("a valid Google sign-in cookie now authenticates locally — the redirect loop is gone", async () => {
    const cookie = await mintProdSessionCookie({ tenantId: "t-g-abc", userId: "u-g-abc" });
    const user = await dev.fromCookieHeader(`${PROD_SESSION_COOKIE}=${cookie}`);
    assert.equal(user?.tenantId, "t-g-abc");
    assert.equal(user?.userId, "u-g-abc");
  });

  it("both cookies present: the dev user wins and the request still resolves", async () => {
    const both = `${DEV_SESSION_COOKIE}=${await mintDevSessionCookie("b")}; ${PROD_SESSION_COOKIE}=${await mintProdSessionCookie({ tenantId: "t-g-abc", userId: "u-g-abc" })}`;
    assert.equal((await dev.fromCookieHeader(both))?.userId, "dev-user-b");
  });

  it("a tampered or forged cookie is refused — acceptance is delegated, never relaxed", async () => {
    const good = await mintProdSessionCookie({ tenantId: "t-g-abc", userId: "u-g-abc" });
    const flipped = `${good.slice(0, -2)}${good.slice(-2) === "aa" ? "bb" : "aa"}`;
    assert.equal(await dev.fromCookieHeader(`${PROD_SESSION_COOKIE}=${flipped}`), null, "tampered signature");
    assert.equal(await dev.fromCookieHeader(`${PROD_SESSION_COOKIE}=garbage.garbage`), null, "garbage");
    // A body that decodes but was never signed with the session key.
    const unsigned = `${Buffer.from(JSON.stringify({ sid: "s", uid: "u", tid: "t", exp: Date.now() + 60e3 })).toString("base64url")}.deadbeef`;
    assert.equal(await dev.fromCookieHeader(`${PROD_SESSION_COOKIE}=${unsigned}`), null, "unsigned payload");
    // Cross-purpose: an invite token is signed with a different HKDF purpose and is not a session.
    assert.equal(await dev.fromCookieHeader(`${PROD_SESSION_COOKIE}=${await mintInviteToken("t1", "u1")}`), null, "invite is not a session");
    // A tampered DEV cookie must not be quietly upgraded by the fallback either.
    const devCookie = await mintDevSessionCookie("a");
    assert.equal(await dev.fromCookieHeader(`${DEV_SESSION_COOKIE}=${devCookie}x`), null, "tampered dev cookie");
    assert.equal(await dev.fromCookieHeader(null), null);
    assert.equal(await dev.fromCookieHeader("unrelated=1"), null);
  });

  it("an expired Google session is refused — the fallback keeps production's fail-closed expiry", async () => {
    // Mint with the clock wound back past the TTL, so the payload's own exp is genuinely in the past.
    const realNow = Date.now;
    Date.now = () => realNow() - (SESSION_TTL_SECONDS + 60) * 1000;
    const expired = await mintProdSessionCookie({ tenantId: "t-g-abc", userId: "u-g-abc" });
    Date.now = realNow;
    // Correctly signed, but past its expiry: both providers must refuse it.
    assert.equal(await new ProdSessionProvider().fromCookieHeader(`${PROD_SESSION_COOKIE}=${expired}`), null);
    assert.equal(await dev.fromCookieHeader(`${PROD_SESSION_COOKIE}=${expired}`), null);
  });
});

describe("production is unaffected", () => {
  it("production still refuses the dev cookie and accepts only a real session", async () => {
    const prod = new ProdSessionProvider();
    const devCookie = await mintDevSessionCookie("a");
    assert.equal(await prod.fromCookieHeader(`${DEV_SESSION_COOKIE}=${devCookie}`), null, "a dev cookie is never a production session");
    const real = await mintProdSessionCookie({ tenantId: "t1", userId: "u1" });
    assert.equal((await prod.fromCookieHeader(`${PROD_SESSION_COOKIE}=${real}`))?.userId, "u1");
  });
});
