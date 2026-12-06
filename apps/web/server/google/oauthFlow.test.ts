/**
 * OAuth flow tests — state/CSRF, PKCE, session binding, identity binding,
 * duplicate/reconnect behaviour. Google is faked at the fetch boundary;
 * secrets and KEK are injected in-memory. No network, no real credentials.
 */
import { strict as assert } from "node:assert";
import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, it } from "node:test";
import { injectKekForTests } from "../crypto";
import { TokenCipher } from "../crypto/tokenCipher";
import { LocalKekService } from "../crypto/KeyEncryptionService";
import { injectSecretProviderForTests, type SecretKey, type SecretProvider } from "../secrets";
import type { AuthenticatedUser } from "../identity";
import { TokenVault, DuplicateAccountError } from "../vault";
import { MemoryGoogleAccountStore } from "../vault/store";
import { OAuthFlow } from "./oauthFlow";
import { SCOPES } from "./oauthConfig";

const CLIENT_ID = "test-client-id.apps.googleusercontent.com";

class FakeSecrets implements SecretProvider {
  private m = new Map<SecretKey, string>([
    ["google_oauth_client_id", CLIENT_ID],
    ["google_oauth_client_secret", "test-client-secret-value"],
  ]);
  async get(k: SecretKey) {
    return this.m.get(k) ?? null;
  }
  async set(k: SecretKey, v: string) {
    this.m.set(k, v);
  }
}

const userA: AuthenticatedUser = { userId: "dev-user-a", tenantId: "t1", sessionId: "sess-a" };
const userB: AuthenticatedUser = { userId: "dev-user-b", tenantId: "t1", sessionId: "sess-b" };

/** Unsigned-JWT id_token exactly as decodeJwtPayload consumes it. */
function fakeIdToken(sub: string, email: string, aud = CLIENT_ID): string {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "none" })}.${enc({ sub, email, iss: "https://accounts.google.com", aud })}.sig`;
}

interface TokenResponseOverrides {
  refresh_token?: string | null;
  scope?: string;
  id_token?: string;
}

/** Fake Google token endpoint; records the request body for PKCE assertions. */
function fakeGoogle(overrides: TokenResponseOverrides = {}) {
  const calls: URLSearchParams[] = [];
  const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body));
    calls.push(body);
    const payload: Record<string, unknown> = {
      access_token: "at-" + randomBytes(4).toString("hex"),
      expires_in: 3600,
      refresh_token: overrides.refresh_token === null ? undefined : (overrides.refresh_token ?? "rt-secret-value"),
      scope: overrides.scope ?? SCOPES.join(" "),
      id_token: overrides.id_token ?? fakeIdToken("sub-123", "a@example.com"),
    };
    return new Response(JSON.stringify(payload), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

let store: MemoryGoogleAccountStore;
let vault: TokenVault;

function makeFlow(fetchImpl: typeof fetch, now?: () => number) {
  return new OAuthFlow({ vault, fetchImpl, now });
}

/** Runs beginAuth; returns the echoed state + the txn cookie the route sets. */
async function begin(flow: OAuthFlow, user: AuthenticatedUser): Promise<{ state: string; cookie: string; url: URL }> {
  const { url, txnCookie } = await flow.beginAuth(user);
  const u = new URL(url);
  return { state: u.searchParams.get("state")!, cookie: txnCookie, url: u };
}

beforeEach(() => {
  injectKekForTests(randomBytes(32));
  injectSecretProviderForTests(new FakeSecrets());
  store = new MemoryGoogleAccountStore();
  vault = new TokenVault(store, new TokenCipher(new LocalKekService(randomBytes(32))));
});

describe("authorization request", () => {
  it("carries exactly the approved scopes, PKCE S256 and offline access", async () => {
    const flow = makeFlow(fakeGoogle().fetchImpl);
    const { url } = await begin(flow, userA);
    assert.equal(url.searchParams.get("scope"), SCOPES.join(" "));
    const scope = url.searchParams.get("scope")!;
    assert.ok(!scope.includes("calendar.readonly"));
    // Phase 2A: calendar.events (read + confirmed insert); never its readonly twin, freebusy or calendarlist.
    assert.ok(/calendar\.events(\s|$)/.test(scope), "calendar.events must be requested");
    assert.ok(!scope.includes("calendar.events.readonly"), "the write scope already includes read — no duplicate");
    assert.ok(!scope.includes("freebusy"));
    assert.ok(!scope.includes("calendarlist"));
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.ok(url.searchParams.get("code_challenge"));
    assert.equal(url.searchParams.get("access_type"), "offline");
    assert.ok(url.searchParams.get("state"));
  });
});

describe("state protection", () => {
  it("valid state succeeds and binds the account", async () => {
    const g = fakeGoogle();
    const flow = makeFlow(g.fetchImpl);
    const { state, cookie } = await begin(flow, userA);
    const res = await flow.handleCallback(userA, new URLSearchParams({ code: "c1", state }), cookie);
    assert.ok(res.ok);
    assert.equal(res.ok && res.account.googleSub, "sub-123");
  });

  it("missing state rejected", async () => {
    const flow = makeFlow(fakeGoogle().fetchImpl);
    const res = await flow.handleCallback(userA, new URLSearchParams({ code: "c1" }), null);
    assert.deepEqual(res, { ok: false, failure: "missing_state" });
  });

  it("altered state rejected before any exchange", async () => {
    const g = fakeGoogle();
    const flow = makeFlow(g.fetchImpl);
    const { state, cookie } = await begin(flow, userA);
    const tampered = state.slice(0, -4) + (state.endsWith("AAAA") ? "BBBB" : "AAAA");
    const res = await flow.handleCallback(userA, new URLSearchParams({ code: "c1", state: tampered }), cookie);
    assert.deepEqual(res, { ok: false, failure: "invalid_state" });
    assert.equal(g.calls.length, 0); // token endpoint never touched
  });

  it("expired state rejected", async () => {
    const g = fakeGoogle();
    let t = Date.now();
    const flow = makeFlow(g.fetchImpl, () => t);
    const { state, cookie } = await begin(flow, userA);
    t += 11 * 60 * 1000; // past the 10-minute TTL
    const res = await flow.handleCallback(userA, new URLSearchParams({ code: "c1", state }), cookie);
    assert.deepEqual(res, { ok: false, failure: "expired_state" });
    assert.equal(g.calls.length, 0);
  });

  it("callback without its txn cookie (cleared after first use) is rejected as replay", async () => {
    const g = fakeGoogle();
    const flow = makeFlow(g.fetchImpl);
    const { state, cookie } = await begin(flow, userA);
    const first = await flow.handleCallback(userA, new URLSearchParams({ code: "c1", state }), cookie);
    assert.ok(first.ok);
    // The route clears the cookie after the first callback — a replayed
    // redirect arrives without it and is refused before any exchange.
    const replay = await flow.handleCallback(userA, new URLSearchParams({ code: "c2", state }), null);
    assert.deepEqual(replay, { ok: false, failure: "replayed_state" });
    assert.equal(g.calls.length, 1); // no second exchange
  });

  it("a txn cookie from a DIFFERENT begin cannot satisfy this state", async () => {
    const g = fakeGoogle();
    const flow = makeFlow(g.fetchImpl);
    const first = await begin(flow, userA);
    const second = await begin(flow, userA);
    const res = await flow.handleCallback(userA, new URLSearchParams({ code: "c1", state: first.state }), second.cookie);
    assert.deepEqual(res, { ok: false, failure: "invalid_state" });
    assert.equal(g.calls.length, 0);
  });

  it("another user/session cannot complete the transaction", async () => {
    const g = fakeGoogle();
    const flow = makeFlow(g.fetchImpl);
    const { state, cookie } = await begin(flow, userA);
    const res = await flow.handleCallback(userB, new URLSearchParams({ code: "c1", state }), cookie);
    assert.deepEqual(res, { ok: false, failure: "session_mismatch" });
    assert.equal(g.calls.length, 0);
  });
});

describe("PKCE", () => {
  it("sends the S256 challenge of the verifier it later exchanges with", async () => {
    const g = fakeGoogle();
    const flow = makeFlow(g.fetchImpl);
    const { state, cookie, url } = await begin(flow, userA);
    const challenge = url.searchParams.get("code_challenge")!;
    await flow.handleCallback(userA, new URLSearchParams({ code: "c1", state }), cookie);
    const verifier = g.calls[0]!.get("code_verifier")!;
    assert.equal(createHash("sha256").update(verifier).digest("base64url"), challenge);
  });

  it("a transaction from a different begin cannot satisfy this exchange (verifier bound to txn)", async () => {
    // Two begins → two distinct verifiers; the state chooses ITS txn's verifier.
    const g = fakeGoogle();
    const flow = makeFlow(g.fetchImpl);
    const b1 = await begin(flow, userA);
    const b2 = await begin(flow, userA);
    await flow.handleCallback(userA, new URLSearchParams({ code: "c", state: b2.state }), b2.cookie);
    const sentVerifier = g.calls[0]!.get("code_verifier")!;
    assert.notEqual(
      createHash("sha256").update(sentVerifier).digest("base64url"),
      b1.url.searchParams.get("code_challenge"),
    );
    assert.equal(
      createHash("sha256").update(sentVerifier).digest("base64url"),
      b2.url.searchParams.get("code_challenge"),
    );
  });
});

describe("identity binding", () => {
  it("binds by stable google sub, persists email + ACTUAL granted scopes", async () => {
    const granted = `${SCOPES[0]}`; // Gmail only — Google granted less than requested
    const g = fakeGoogle({ scope: granted });
    const flow = makeFlow(g.fetchImpl);
    const { state, cookie } = await begin(flow, userA);
    const res = await flow.handleCallback(userA, new URLSearchParams({ code: "c1", state }), cookie);
    assert.ok(res.ok);
    const row = store.rawRows()[0]!;
    assert.equal(row.googleSub, "sub-123");
    assert.equal(row.email, "a@example.com");
    assert.deepEqual(row.grantedScopes, [SCOPES[0]]);
  });

  it("rejects an id_token minted for a different audience", async () => {
    const g = fakeGoogle({ id_token: fakeIdToken("sub-999", "x@example.com", "other-client") });
    const flow = makeFlow(g.fetchImpl);
    const { state, cookie } = await begin(flow, userA);
    const res = await flow.handleCallback(userA, new URLSearchParams({ code: "c1", state }), cookie);
    assert.deepEqual(res, { ok: false, failure: "identity_missing" });
    assert.equal(store.rawRows().length, 0);
  });

  it("same google account reconnect by the same user is deterministic (one row, refreshed)", async () => {
    const flow1 = makeFlow(fakeGoogle({ refresh_token: "rt-first" }).fetchImpl);
    const b1 = await begin(flow1, userA);
    await flow1.handleCallback(userA, new URLSearchParams({ code: "c1", state: b1.state }), b1.cookie);
    const before = store.rawRows()[0]!;

    const flow2 = makeFlow(fakeGoogle({ refresh_token: "rt-second" }).fetchImpl);
    const b2 = await begin(flow2, userA);
    const res = await flow2.handleCallback(userA, new URLSearchParams({ code: "c2", state: b2.state }), b2.cookie);
    assert.ok(res.ok);
    assert.equal(store.rawRows().length, 1);
    const after = store.rawRows()[0]!;
    assert.equal(after.id, before.id);
    assert.notEqual(after.encryptedRefreshToken, before.encryptedRefreshToken);
    assert.equal(after.reconnectRequiredAt, null);
  });

  it("user B cannot overwrite user A's google connection", async () => {
    const flowA = makeFlow(fakeGoogle().fetchImpl);
    const bA = await begin(flowA, userA);
    await flowA.handleCallback(userA, new URLSearchParams({ code: "c1", state: bA.state }), bA.cookie);

    const flowB = makeFlow(fakeGoogle().fetchImpl); // same google sub-123
    const bB = await begin(flowB, userB);
    const res = await flowB.handleCallback(userB, new URLSearchParams({ code: "c2", state: bB.state }), bB.cookie);
    assert.deepEqual(res, { ok: false, failure: "duplicate_account" });
    const row = store.rawRows()[0]!;
    assert.equal(row.userId, "dev-user-a"); // untouched
    assert.equal(store.rawRows().length, 1);
  });

  it("vault.connect throws typed DuplicateAccountError (route maps to 409)", async () => {
    await vault.connect(userA, { googleSub: "s", email: "a@x", refreshToken: "rt", grantedScopes: [] });
    await assert.rejects(
      vault.connect(userB, { googleSub: "s", email: "a@x", refreshToken: "rt2", grantedScopes: [] }),
      DuplicateAccountError,
    );
  });
});

describe("secret hygiene", () => {
  it("no refresh token or client secret reaches console logs during a full connect", async () => {
    const logged: string[] = [];
    const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    for (const k of Object.keys(orig) as (keyof typeof orig)[]) {
      console[k] = (...args: unknown[]) => logged.push(args.map(String).join(" "));
    }
    try {
      const flow = makeFlow(fakeGoogle({ refresh_token: "rt-super-secret" }).fetchImpl);
      const { state, cookie } = await begin(flow, userA);
      await flow.handleCallback(userA, new URLSearchParams({ code: "c1", state }), cookie);
    } finally {
      Object.assign(console, orig);
    }
    const all = logged.join("\n");
    assert.ok(!all.includes("rt-super-secret"));
    assert.ok(!all.includes("test-client-secret-value"));
    // ...and the at-rest row never contains the plaintext either.
    assert.ok(!JSON.stringify(store.rawRows()).includes("rt-super-secret"));
  });
});
