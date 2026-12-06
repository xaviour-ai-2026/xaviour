/**
 * Pre-launch outer-gate tests: constant-time password verification against
 * the secret store, signed access-cookie round trip, expiry/tamper fail-closed,
 * cross-purpose refusal (an access cookie is NOT a session), and the failed-
 * attempt limiter.
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";
import { injectKekForTests } from "../crypto";
import { injectSecretProviderForTests } from "../secrets";
import type { SecretProvider } from "../secrets";
import {
  ACCESS_COOKIE,
  attemptAllowed,
  hasValidAccessCookie,
  mintAccessCookie,
  verifyAccessPassword,
} from "./accessGate";
import { ProdSessionProvider } from "./prodSession";

const PASSWORD = "correct-horse-gate-9";
const provider: SecretProvider = {
  async get(key) {
    return key === "access_password" ? PASSWORD : null;
  },
  async set() {},
};

before(() => {
  injectKekForTests(randomBytes(32));
  injectSecretProviderForTests(provider);
});

describe("access password", () => {
  it("accepts the configured password and refuses everything else", async () => {
    assert.equal(await verifyAccessPassword(PASSWORD), true);
    assert.equal(await verifyAccessPassword("wrong"), false);
    assert.equal(await verifyAccessPassword(""), false);
    assert.equal(await verifyAccessPassword(PASSWORD + " "), false);
  });

  it("fails closed when no password is configured", async () => {
    injectSecretProviderForTests({ async get() { return null; }, async set() {} });
    assert.equal(await verifyAccessPassword(PASSWORD), false);
    injectSecretProviderForTests(provider);
  });
});

describe("access cookie", () => {
  it("round-trips through the cookie header check", async () => {
    const cookie = await mintAccessCookie();
    assert.equal(await hasValidAccessCookie(`${ACCESS_COOKIE}=${cookie}`), true);
    assert.ok(!cookie.includes(PASSWORD), "cookie must never carry the password");
  });

  it("refuses absence, garbage, and tampering", async () => {
    const cookie = await mintAccessCookie();
    assert.equal(await hasValidAccessCookie(null), false);
    assert.equal(await hasValidAccessCookie(`${ACCESS_COOKIE}=garbage.garbage`), false);
    assert.equal(await hasValidAccessCookie(`${ACCESS_COOKIE}=${cookie.slice(0, -4)}AAAA`), false);
  });

  it("an access cookie is NOT a session — the app stays locked behind identity", async () => {
    const cookie = await mintAccessCookie();
    assert.equal(await new ProdSessionProvider().fromCookieHeader(`xav_session=${cookie}`), null);
  });
});

describe("attempt limiter", () => {
  it("caps failed attempts per IP inside the window, other IPs unaffected", () => {
    for (let i = 0; i < 10; i++) assert.equal(attemptAllowed("203.0.113.9"), true, `attempt ${i + 1}`);
    assert.equal(attemptAllowed("203.0.113.9"), false, "11th attempt must be refused");
    assert.equal(attemptAllowed("203.0.113.10"), true, "a different IP has its own bucket");
  });
});
