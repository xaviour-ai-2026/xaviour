/**
 * Sign-in flow tests: identity-only scopes on the authorize URL, cookie-
 * carried txn binding, replay refusal, unverified-email refusal, and the
 * allowlist + deterministic provisioning that authorize a sign-in.
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";
import { injectKekForTests } from "../crypto";
import { injectSecretProviderForTests, type SecretProvider } from "../secrets";
import { identityIdsFor, isInvited } from "../identity/googleSignin";
import { injectAllowlistSourceForTests } from "../identity/allowlist";
import { SigninFlow } from "./signinFlow";

const CLIENT_ID = "client-123.apps.googleusercontent.com";
const provider = (invited: string[] | null): SecretProvider => ({
  async get(key) {
    if (key === "google_oauth_client_id") return CLIENT_ID;
    if (key === "google_oauth_client_secret") return "client-secret";
    if (key === "invited_emails") return invited === null ? null : JSON.stringify(invited);
    return null;
  },
  async set() {},
});

before(() => {
  injectKekForTests(randomBytes(32));
  injectSecretProviderForTests(provider(["Invited@Example.com"]));
  injectAllowlistSourceForTests(async () => JSON.stringify(["Invited@Example.com"]), async () => null);
});

const idToken = (claims: object) =>
  `h.${Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: CLIENT_ID, ...claims })).toString("base64url")}.s`;

const googleOk = (claims: object): typeof fetch =>
  (async () => new Response(JSON.stringify({ id_token: idToken(claims) }), { status: 200 })) as typeof fetch;

async function startedFlow(fetchImpl: typeof fetch) {
  const flow = new SigninFlow({ fetchImpl });
  const nonce = SigninFlow.mintNonce();
  const { url, txnCookie } = await flow.beginSignin(nonce);
  const u = new URL(url);
  return { flow, nonce, cookie: txnCookie, state: u.searchParams.get("state")!, url: u };
}

describe("sign-in authorization URL", () => {
  it("asks for identity only: openid email, no offline access, no restricted scopes", async () => {
    const { url } = await startedFlow(googleOk({}));
    assert.equal(url.searchParams.get("scope"), "openid email");
    assert.equal(url.searchParams.get("access_type"), null);
    assert.equal(url.searchParams.get("prompt"), "select_account");
    assert.ok(!/gmail|calendar/.test(url.searchParams.get("scope") ?? ""));
  });
});

describe("sign-in callback", () => {
  const claims = { sub: "g-sub-1", email: "invited@example.com", email_verified: true };

  it("returns the verified identity for a well-formed round trip", async () => {
    const { flow, cookie, state } = await startedFlow(googleOk(claims));
    const result = await flow.handleCallback(cookie, new URLSearchParams({ state, code: "c" }));
    assert.deepEqual(result, { ok: true, sub: "g-sub-1", email: "invited@example.com" });
  });

  it("refuses a foreign or missing txn cookie — a stolen redirect completes nowhere else", async () => {
    const a = await startedFlow(googleOk(claims));
    const other = await startedFlow(googleOk(claims));
    // A different browser's cookie: nonce does not match this state.
    const r1 = await a.flow.handleCallback(other.cookie, new URLSearchParams({ state: a.state, code: "c" }));
    assert.deepEqual(r1, { ok: false, failure: "nonce_mismatch" });
    const b = await startedFlow(googleOk(claims));
    const r2 = await b.flow.handleCallback(null, new URLSearchParams({ state: b.state, code: "c" }));
    assert.deepEqual(r2, { ok: false, failure: "replayed_state" });
    // A tampered cookie fails signature verification the same way.
    const c = await startedFlow(googleOk(claims));
    const r3 = await c.flow.handleCallback(`${c.cookie}xx`, new URLSearchParams({ state: c.state, code: "c" }));
    assert.deepEqual(r3, { ok: false, failure: "replayed_state" });
  });

  it("a replayed redirect without its cleared cookie is refused", async () => {
    const { flow, cookie, state } = await startedFlow(googleOk(claims));
    await flow.handleCallback(cookie, new URLSearchParams({ state, code: "c" }));
    // The route clears the cookie after the first callback.
    const replay = await flow.handleCallback(null, new URLSearchParams({ state, code: "c" }));
    assert.deepEqual(replay, { ok: false, failure: "replayed_state" });
  });

  it("refuses an unverified email — it must never satisfy the allowlist", async () => {
    const { flow, cookie, state } = await startedFlow(googleOk({ ...claims, email_verified: false }));
    const result = await flow.handleCallback(cookie, new URLSearchParams({ state, code: "c" }));
    assert.deepEqual(result, { ok: false, failure: "email_unverified" });
  });

  it("refuses a wrong audience", async () => {
    const { flow, cookie, state } = await startedFlow(googleOk({ ...claims, aud: "someone-else" }));
    const result = await flow.handleCallback(cookie, new URLSearchParams({ state, code: "c" }));
    assert.deepEqual(result, { ok: false, failure: "identity_missing" });
  });

  it("a CONNECT-flow state is not a sign-in state", async () => {
    const { flow, cookie } = await startedFlow(googleOk(claims));
    const result = await flow.handleCallback(cookie, new URLSearchParams({ state: "not-a-signin-state", code: "c" }));
    assert.deepEqual(result, { ok: false, failure: "invalid_state" });
  });
});

describe("allowlist + provisioning", () => {
  it("matches invited emails case-insensitively", async () => {
    assert.equal(await isInvited("invited@example.com"), true);
    assert.equal(await isInvited("INVITED@EXAMPLE.COM"), true);
    assert.equal(await isInvited("stranger@example.com"), false);
  });

  it("fails closed with no or malformed list", async () => {
    // Both sources unusable — the dual read has nothing to trust.
    for (const bad of [null, "not json", JSON.stringify({ not: "a list" }), JSON.stringify([])]) {
      injectAllowlistSourceForTests(async () => bad, async () => null);
      assert.equal(await isInvited("invited@example.com"), false, `raw=${String(bad)}`);
    }
    injectAllowlistSourceForTests(async () => JSON.stringify(["Invited@Example.com"]), async () => null);
  });

  it("derives stable, distinct tenant/user ids from the Google sub", () => {
    const a = identityIdsFor("g-sub-1");
    assert.deepEqual(a, identityIdsFor("g-sub-1"), "same identity, same ids — no duplicate accounts");
    assert.notDeepEqual(a, identityIdsFor("g-sub-2"));
    assert.match(a.tenantId, /^t-g-[0-9a-f]{20}$/);
    assert.match(a.userId, /^u-g-[0-9a-f]{20}$/);
  });
});

/* ── allowlist source: SSM first, legacy secret as the migration-window fallback ── */

describe("allowlist dual read", () => {
  const only = (raw: string | null) => { injectAllowlistSourceForTests(async () => raw, async () => null); };
  const both = (param: string | null, secret: string | null) => { injectAllowlistSourceForTests(async () => param, async () => secret); };

  it("uses the SSM parameter when it holds a usable list", async () => {
    only(JSON.stringify(["Invited@Example.com"]));
    assert.equal(await isInvited("invited@example.com"), true);
    assert.equal(await isInvited("stranger@example.com"), false);
  });

  it("falls back to the legacy secret when the parameter is missing, malformed, or empty", async () => {
    for (const bad of [null, "not json", JSON.stringify([]), JSON.stringify({ not: "a list" })]) {
      both(bad, JSON.stringify(["legacy@example.com"]));
      assert.equal(await isInvited("legacy@example.com"), true, `parameter=${String(bad)}`);
    }
  });

  it("never merges the two sources — a usable parameter wins outright", async () => {
    both(JSON.stringify(["param@example.com"]), JSON.stringify(["legacy@example.com"]));
    assert.equal(await isInvited("param@example.com"), true);
    assert.equal(await isInvited("legacy@example.com"), false, "the legacy list must not be merged in");
  });

  it("refuses a partially malformed list rather than trusting half of it", async () => {
    both(JSON.stringify(["good@example.com", 42]), JSON.stringify(["legacy@example.com"]));
    assert.equal(await isInvited("good@example.com"), false, "a list with a non-address entry is not usable");
    assert.equal(await isInvited("legacy@example.com"), true, "so the legacy source answers instead");
  });

  it("fails closed when neither source is usable", async () => {
    both(null, null);
    assert.equal(await isInvited("invited@example.com"), false);
    injectAllowlistSourceForTests(async () => JSON.stringify(["Invited@Example.com"]), async () => null);
  });
});
