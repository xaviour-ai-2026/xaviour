/**
 * Phase 2B security gate: native iOS sign-in and opaque mobile sessions.
 * Google is a fake fetch; the vault is memory with an injected KEK; the
 * allowlist and identity derivation are injected. Pins: the exchange only
 * completes against OUR iOS client, identity is nonce/audience/email-verified
 * bound, tenant binding is deterministic and cannot cross accounts, the
 * session is opaque + revocable + expiring, no Google material is ever
 * returned, and the whole surface is absent when the switch is off.
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { before, beforeEach, describe, it } from "node:test";
import { injectKekForTests, getTokenCipher } from "../crypto";
import { TokenVault } from "../vault";
import { MemoryGoogleAccountStore } from "../vault/store";
import { TokenBroker } from "../google/tokenBroker";
import { MobileExchangeFlow, expectedRedirectUri, iosOAuthClientId, mobileAuthEnabled } from "../google/mobileOAuth";
import { identityIdsFor } from "./googleSignin";
import {
  MemoryMobileSessionStore,
  MobileSessions,
  MOBILE_SESSION_TTL_MS,
  hashToken,
  injectMobileSessionsForTests,
  looksLikeMobileToken,
} from "./mobileSessions";
import { resolveUser } from "./index";

const IOS_CLIENT = "123456789012-testclientid.apps.googleusercontent.com";
const WEB_CLIENT = "123456789012-webclientid.apps.googleusercontent.com";
const REDIRECT = expectedRedirectUri(IOS_CLIENT);
const VERIFIER = "v".repeat(43);
const NONCE = "n".repeat(24);

const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const idToken = (claims: Record<string, unknown>) => `${b64url({ alg: "RS256" })}.${b64url(claims)}.sig`;
const goodClaims = (over: Record<string, unknown> = {}) => ({
  iss: "https://accounts.google.com",
  aud: IOS_CLIENT,
  sub: "sub-alpha",
  email: "Alpha@Example.com",
  email_verified: true,
  nonce: NONCE,
  exp: Math.floor(Date.now() / 1000) + 3600,
  ...over,
});

/** A Google token endpoint that records what it was asked and answers with claims. */
function fakeGoogle(claims: Record<string, unknown>, opts: { refresh?: string | null; status?: number } = {}) {
  const calls: URLSearchParams[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    calls.push(new URLSearchParams(init?.body as string));
    if (opts.status) return new Response("{}", { status: opts.status });
    return Response.json({
      access_token: "at-secret",
      expires_in: 3600,
      refresh_token: opts.refresh === undefined ? "rt-secret" : opts.refresh,
      scope: "openid email https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar.events",
      id_token: idToken(claims),
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

let accounts: MemoryGoogleAccountStore;
let vault: TokenVault;
const ensured: string[] = [];

function flow(fetchImpl: typeof fetch, over: Partial<ConstructorParameters<typeof MobileExchangeFlow>[0]> = {}) {
  return new MobileExchangeFlow({
    vault,
    fetchImpl,
    clientId: IOS_CLIENT,
    identityIdsFor,
    // Stand-in for the Early Access gate (the real one is exercised on Postgres in mobileAdmission.test.ts):
    // admits alpha and records the tenant/user it would create.
    admit: async (u, email) => {
      if (email !== "alpha@example.com") return { admitted: false };
      ensured.push(`${u.tenantId}/${u.userId}`);
      return { admitted: true };
    },
    ...over,
  });
}

const input = { code: "4/0Agoodcode-abcdef", codeVerifier: VERIFIER, redirectUri: REDIRECT, nonce: NONCE };

describe("native iOS exchange", () => {
  before(() => injectKekForTests(randomBytes(32)));
  beforeEach(async () => {
    accounts = new MemoryGoogleAccountStore();
    vault = new TokenVault(accounts, await getTokenCipher());
    ensured.length = 0;
    delete process.env.XAVIOUR_IOS_OAUTH_CLIENT_ID;
  });

  it("exchanges with the iOS client, PKCE verifier and NO client secret", async () => {
    const g = fakeGoogle(goodClaims());
    const r = await flow(g.fetchImpl).exchange(input);
    assert.ok(r.ok, "expected success");
    const sent = g.calls[0]!;
    assert.equal(sent.get("client_id"), IOS_CLIENT);
    assert.equal(sent.get("code_verifier"), VERIFIER);
    assert.equal(sent.get("redirect_uri"), REDIRECT);
    assert.equal(sent.get("client_secret"), null);
  });

  it("binds identity deterministically to the same tenant as web sign-in and provisions it", async () => {
    const r = await flow(fakeGoogle(goodClaims()).fetchImpl).exchange(input);
    assert.ok(r.ok);
    assert.deepEqual({ tenantId: r.user.tenantId, userId: r.user.userId }, identityIdsFor("sub-alpha"));
    assert.deepEqual(ensured, [`${r.user.tenantId}/${r.user.userId}`]);
    assert.equal(r.email, "alpha@example.com");
  });

  it("stores the refresh token encrypted in the vault, tagged ios, and never returns it", async () => {
    const r = await flow(fakeGoogle(goodClaims()).fetchImpl).exchange(input);
    assert.ok(r.ok);
    const row = accounts.rawRows()[0]!;
    assert.equal(row.oauthClient, "ios");
    assert.ok(row.encryptedRefreshToken && !row.encryptedRefreshToken.includes("rt-secret"));
    assert.equal(JSON.stringify({ ...r, accessToken: undefined }).includes("rt-secret"), false);
  });

  it("refuses an ID token minted for another client (the web client)", async () => {
    const r = await flow(fakeGoogle(goodClaims({ aud: WEB_CLIENT })).fetchImpl).exchange(input);
    assert.deepEqual(r, { ok: false, failure: "identity_missing" });
    assert.equal(accounts.rawRows().length, 0);
  });

  it("refuses a nonce mismatch, an unverified email, an expired token and a bad issuer", async () => {
    assert.equal((await flow(fakeGoogle(goodClaims({ nonce: "other" })).fetchImpl).exchange(input) as { failure?: string }).failure, "nonce_mismatch");
    assert.equal((await flow(fakeGoogle(goodClaims({ email_verified: false })).fetchImpl).exchange(input) as { failure?: string }).failure, "email_unverified");
    assert.equal((await flow(fakeGoogle(goodClaims({ exp: 1 })).fetchImpl).exchange(input) as { failure?: string }).failure, "identity_missing");
    assert.equal((await flow(fakeGoogle(goodClaims({ iss: "https://evil.example" })).fetchImpl).exchange(input) as { failure?: string }).failure, "identity_missing");
    assert.equal(accounts.rawRows().length, 0);
  });

  it("refuses a redirect URI that is not our own client's reversed id", async () => {
    const g = fakeGoogle(goodClaims());
    const r = await flow(g.fetchImpl).exchange({ ...input, redirectUri: "com.googleusercontent.apps.other:/oauth2redirect" });
    assert.deepEqual(r, { ok: false, failure: "redirect_mismatch" });
    assert.equal(g.calls.length, 0, "no exchange attempted");
  });

  it("refuses an identity the capacity gate does not admit, without storing anything", async () => {
    const r = await flow(fakeGoogle(goodClaims({ sub: "sub-beta", email: "beta@example.com" })).fetchImpl).exchange(input);
    assert.deepEqual(r, { ok: false, failure: "not_admitted" });
    assert.equal(accounts.rawRows().length, 0);
    assert.equal(ensured.length, 0);
  });

  it("is disabled when no iOS client is configured", async () => {
    assert.equal(iosOAuthClientId(), null);
    assert.equal(mobileAuthEnabled(), false);
    const r = await flow(fakeGoogle(goodClaims()).fetchImpl, { clientId: null }).exchange(input);
    assert.deepEqual(r, { ok: false, failure: "disabled" });
    process.env.XAVIOUR_IOS_OAUTH_CLIENT_ID = IOS_CLIENT;
    assert.equal(mobileAuthEnabled(), true);
    delete process.env.XAVIOUR_IOS_OAUTH_CLIENT_ID;
  });

  it("the broker refreshes an ios-issued token with the iOS client and no secret", async () => {
    await flow(fakeGoogle(goodClaims()).fetchImpl).exchange(input);
    const account = accounts.rawRows()[0]!;
    process.env.XAVIOUR_IOS_OAUTH_CLIENT_ID = IOS_CLIENT;
    const calls: URLSearchParams[] = [];
    const refreshFetch = (async (_u: string, init?: RequestInit) => {
      calls.push(new URLSearchParams(init?.body as string));
      return Response.json({ access_token: "at-2", expires_in: 3600 });
    }) as unknown as typeof fetch;
    const token = await new TokenBroker(vault, refreshFetch).accessTokenFor(account);
    delete process.env.XAVIOUR_IOS_OAUTH_CLIENT_ID;
    assert.equal(token, "at-2");
    assert.equal(calls[0]!.get("client_id"), IOS_CLIENT);
    assert.equal(calls[0]!.get("client_secret"), null);
    assert.equal(calls[0]!.get("refresh_token"), "rt-secret");
  });
});

describe("opaque mobile sessions", () => {
  let store: MemoryMobileSessionStore;
  let now = Date.now();
  let sessions: MobileSessions;
  const alpha = { tenantId: "t-a", userId: "u-a" };
  const beta = { tenantId: "t-b", userId: "u-b" };

  beforeEach(() => {
    store = new MemoryMobileSessionStore();
    now = Date.now();
    sessions = new MobileSessions(store, () => now);
    injectMobileSessionsForTests(sessions);
    process.env.XAVIOUR_IOS_OAUTH_CLIENT_ID = IOS_CLIENT;
  });

  it("mints a random opaque token whose plaintext is never at rest", async () => {
    const s = await sessions.mint(alpha);
    assert.ok(looksLikeMobileToken(s.token));
    assert.equal(store.rawRows()[0]!.tokenHash, hashToken(s.token));
    assert.equal(JSON.stringify(store.rawRows()).includes(s.token), false);
    const u = await sessions.resolve(s.token);
    assert.deepEqual({ tenantId: u?.tenantId, userId: u?.userId }, alpha);
    assert.equal(u?.sessionId, s.sessionId);
  });

  it("cannot cross tenants: alpha's token never resolves to beta, and tampering fails", async () => {
    const a = await sessions.mint(alpha);
    const b = await sessions.mint(beta);
    assert.equal((await sessions.resolve(a.token))?.tenantId, "t-a");
    assert.equal((await sessions.resolve(b.token))?.tenantId, "t-b");
    const flipped = a.token.slice(0, -1) + (a.token.endsWith("A") ? "B" : "A");
    assert.equal(await sessions.resolve(flipped), null);
  });

  it("expires and revokes server-side", async () => {
    const s = await sessions.mint(alpha);
    now += MOBILE_SESSION_TTL_MS + 1;
    assert.equal(await sessions.resolve(s.token), null, "expired");
    now -= MOBILE_SESSION_TTL_MS + 1;
    assert.ok(await sessions.resolve(s.token));
    assert.equal(await sessions.revoke(s.token), true);
    assert.equal(await sessions.resolve(s.token), null, "revoked");
    assert.equal(await sessions.revoke("xms_nonsense"), false);
  });

  it("resolveUser accepts the opaque bearer only while native auth is enabled", async () => {
    const s = await sessions.mint(alpha);
    const req = new Request("https://x.test/api/v1/moments", { headers: { authorization: `Bearer ${s.token}` } });
    assert.equal((await resolveUser(req))?.userId, "u-a");
    delete process.env.XAVIOUR_IOS_OAUTH_CLIENT_ID;
    assert.equal(await resolveUser(req), null, "switch off = transport absent");
    assert.equal(await resolveUser(new Request("https://x.test/", { headers: { authorization: `Bearer xms_${"a".repeat(43)}` } })), null);
  });
});
