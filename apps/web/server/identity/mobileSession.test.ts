/**
 * The mobile session boundary. This is the only new authentication surface in
 * the iOS milestone, so these tests pin the properties that make it safe to
 * hand the same engine to a second client: a bearer token must prove who you
 * are, expire, resist tampering, and never be interchangeable with the
 * browser's cookie key. KEK is injected in-memory — no network, no secrets.
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";
import { deriveSigningKey, injectKekForTests, signPayload } from "../crypto";
import { mintMobileSessionToken, resolveUser, mintDevSessionCookie, DEV_SESSION_COOKIE } from "./index";

const bearer = (token: string) =>
  new Request("https://x.test/api/v1/moments", { headers: { authorization: `Bearer ${token}` } });

describe("mobile session (bearer transport)", () => {
  before(() => {
    injectKekForTests(randomBytes(32));
  });

  it("a freshly minted token resolves to the right user and tenant", async () => {
    const { token, userId } = await mintMobileSessionToken("a");
    const user = await resolveUser(bearer(token));
    assert.ok(user, "expected a session");
    assert.equal(user.userId, userId);
    assert.equal(user.userId, "dev-user-a");
    assert.equal(user.tenantId, "dev-tenant-1");
    assert.ok(user.sessionId.length > 0);
  });

  it("two users get distinct identities from the same endpoint", async () => {
    const a = await resolveUser(bearer((await mintMobileSessionToken("a")).token));
    const b = await resolveUser(bearer((await mintMobileSessionToken("b")).token));
    assert.notEqual(a?.userId, b?.userId);
  });

  it("a tampered payload is refused (signature covers the claims)", async () => {
    const { token } = await mintMobileSessionToken("a");
    const [body, mac] = token.split(".");
    // Re-encode the payload as dev-user-b while keeping A's signature.
    const claims = JSON.parse(Buffer.from(body!, "base64url").toString("utf8"));
    claims.uid = "dev-user-b";
    const forged = `${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${mac}`;
    assert.equal(await resolveUser(bearer(forged)), null);
  });

  it("an expired token is refused even though its signature is valid", async () => {
    const key = await deriveSigningKey("mobile-session");
    const expired = signPayload(
      { sid: "s", uid: "dev-user-a", tid: "dev-tenant-1", exp: Date.now() - 1 },
      key,
    );
    assert.equal(await resolveUser(bearer(expired)), null);
  });

  it("a token missing its expiry is refused rather than treated as eternal", async () => {
    const key = await deriveSigningKey("mobile-session");
    const noExp = signPayload({ sid: "s", uid: "dev-user-a", tid: "dev-tenant-1" }, key);
    assert.equal(await resolveUser(bearer(noExp)), null);
  });

  it("the browser cookie key cannot sign a bearer token", async () => {
    // Key separation: the two transports share the KEK but not the derived key,
    // so a stolen cookie value is useless as an API token and vice versa.
    const cookieKey = await deriveSigningKey("dev-session");
    const crossSigned = signPayload(
      { sid: "s", uid: "dev-user-a", tid: "dev-tenant-1", exp: Date.now() + 60_000 },
      cookieKey,
    );
    assert.equal(await resolveUser(bearer(crossSigned)), null);
  });

  it("no credential at all resolves to no session", async () => {
    assert.equal(await resolveUser(new Request("https://x.test/api/v1/moments")), null);
    assert.equal(
      await resolveUser(
        new Request("https://x.test/", { headers: { authorization: "Bearer not-a-token" } }),
      ),
      null,
    );
    // A bare token without the scheme is not accepted either.
    const { token } = await mintMobileSessionToken("a");
    assert.equal(
      await resolveUser(new Request("https://x.test/", { headers: { authorization: token } })),
      null,
    );
  });

  it("the browser cookie still authenticates through the same resolver", async () => {
    // Regression: adding the bearer path must not have displaced the web client.
    const cookie = await mintDevSessionCookie("a");
    const user = await resolveUser(
      new Request("https://x.test/", { headers: { cookie: `${DEV_SESSION_COOKIE}=${cookie}` } }),
    );
    assert.equal(user?.userId, "dev-user-a");
  });
});
