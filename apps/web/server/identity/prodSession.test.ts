/**
 * Production identity tests: invite → session exchange, expiry fail-closed,
 * cross-purpose refusal (an invite can never pass as a session and vice
 * versa), and tamper rejection.
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";
import { injectKekForTests } from "../crypto";
import {
  PROD_SESSION_COOKIE,
  ProdSessionProvider,
  mintInviteToken,
  mintProdSessionCookie,
  verifyInviteToken,
} from "./prodSession";

before(() => injectKekForTests(randomBytes(32)));

describe("invite tokens", () => {
  it("round-trips tenant and user", async () => {
    const token = await mintInviteToken("t-reviewer", "u-google-reviewer");
    const p = await verifyInviteToken(token);
    assert.equal(p?.tid, "t-reviewer");
    assert.equal(p?.uid, "u-google-reviewer");
  });

  it("expires — an old invite is refused, not honored", async () => {
    const token = await mintInviteToken("t1", "u1", -1000);
    assert.equal(await verifyInviteToken(token), null);
  });

  it("rejects tampering", async () => {
    const token = await mintInviteToken("t1", "u1");
    assert.equal(await verifyInviteToken(token.slice(0, -4) + "AAAA"), null);
  });

  it("refuses malformed ids at mint time", async () => {
    await assert.rejects(mintInviteToken("bad tenant!", "u1"), /Invalid tenant\/user id shape/);
  });
});

describe("production sessions", () => {
  it("a minted session cookie authenticates through the provider", async () => {
    const cookie = await mintProdSessionCookie({ tenantId: "t1", userId: "u1" });
    const user = await new ProdSessionProvider().fromCookieHeader(`${PROD_SESSION_COOKIE}=${cookie}`);
    assert.equal(user?.tenantId, "t1");
    assert.equal(user?.userId, "u1");
    assert.ok(user?.sessionId);
  });

  it("an INVITE token is NOT a session — separate HKDF purposes", async () => {
    const invite = await mintInviteToken("t1", "u1");
    assert.equal(await new ProdSessionProvider().fromCookieHeader(`${PROD_SESSION_COOKIE}=${invite}`), null);
  });

  it("a SESSION cookie is NOT an invite", async () => {
    const cookie = await mintProdSessionCookie({ tenantId: "t1", userId: "u1" });
    assert.equal(await verifyInviteToken(cookie), null);
  });

  it("absent/garbage cookies resolve to null", async () => {
    const p = new ProdSessionProvider();
    assert.equal(await p.fromCookieHeader(null), null);
    assert.equal(await p.fromCookieHeader(`${PROD_SESSION_COOKIE}=garbage.garbage`), null);
  });
});
