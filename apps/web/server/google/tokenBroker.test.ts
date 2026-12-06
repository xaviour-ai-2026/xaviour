/**
 * Token broker tests: memory-only access tokens, per-account isolation under
 * concurrency, coalesced refresh, invalid_grant → reconnect-required (no
 * crash-loop), and refusal to act on flagged accounts.
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { beforeEach, describe, it } from "node:test";
import { LocalKekService } from "../crypto/KeyEncryptionService";
import { TokenCipher } from "../crypto/tokenCipher";
import { injectSecretProviderForTests, type SecretKey, type SecretProvider } from "../secrets";
import type { AuthenticatedUser } from "../identity";
import { ReconnectRequiredError, TokenVault, APPROVED_SCOPES } from "../vault";
import { MemoryGoogleAccountStore } from "../vault/store";
import { TokenBroker } from "./tokenBroker";

class FakeSecrets implements SecretProvider {
  async get(k: SecretKey) {
    if (k === "google_oauth_client_id") return "cid";
    if (k === "google_oauth_client_secret") return "csecret";
    return null;
  }
  async set() {}
}

const userA: AuthenticatedUser = { userId: "u-a", tenantId: "t1", sessionId: "s" };
const userB: AuthenticatedUser = { userId: "u-b", tenantId: "t1", sessionId: "s2" };

let store: MemoryGoogleAccountStore;
let vault: TokenVault;

beforeEach(() => {
  injectSecretProviderForTests(new FakeSecrets());
  store = new MemoryGoogleAccountStore();
  vault = new TokenVault(store, new TokenCipher(new LocalKekService(randomBytes(32))));
});

async function connect(user: AuthenticatedUser, sub: string, rt: string) {
  return vault.connect(user, {
    googleSub: sub,
    email: `${sub}@example.com`,
    refreshToken: rt,
    grantedScopes: [APPROVED_SCOPES.gmail],
  });
}

/** Fake token endpoint mapping refresh_token → distinct access token. */
function fakeRefresh(map: Record<string, string>, counters: Record<string, number> = {}) {
  return (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body));
    const rt = body.get("refresh_token") ?? "";
    counters[rt] = (counters[rt] ?? 0) + 1;
    const at = map[rt];
    if (!at) {
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    }
    return new Response(JSON.stringify({ access_token: at, expires_in: 3600 }), { status: 200 });
  }) as typeof fetch;
}

describe("refresh isolation", () => {
  it("concurrent A/B refresh never crosses accounts", async () => {
    const a = await connect(userA, "sub-a", "rt-a");
    const b = await connect(userB, "sub-b", "rt-b");
    const broker = new TokenBroker(vault, fakeRefresh({ "rt-a": "at-for-a", "rt-b": "at-for-b" }));
    const results = await Promise.all([
      broker.accessTokenFor(a),
      broker.accessTokenFor(b),
      broker.accessTokenFor(a),
      broker.accessTokenFor(b),
    ]);
    assert.deepEqual(results, ["at-for-a", "at-for-b", "at-for-a", "at-for-b"]);
  });

  it("concurrent refreshes for ONE account coalesce into a single token call", async () => {
    const a = await connect(userA, "sub-a", "rt-a");
    const counters: Record<string, number> = {};
    const broker = new TokenBroker(vault, fakeRefresh({ "rt-a": "at-a" }, counters));
    await Promise.all(Array.from({ length: 5 }, () => broker.accessTokenFor(a)));
    assert.equal(counters["rt-a"], 1);
  });

  it("expiry margin triggers a fresh refresh instead of serving a dying token", async () => {
    const a = await connect(userA, "sub-a", "rt-a");
    let t = 1_000_000;
    const counters: Record<string, number> = {};
    const broker = new TokenBroker(vault, fakeRefresh({ "rt-a": "at-a" }, counters), () => t);
    await broker.accessTokenFor(a);
    t += 3600 * 1000; // past expiry (margin already applied)
    await broker.accessTokenFor(a);
    assert.equal(counters["rt-a"], 2);
  });
});

describe("invalid_grant handling", () => {
  it("marks reconnect-required, throws typed error, and refuses further calls without looping", async () => {
    const a = await connect(userA, "sub-a", "rt-dead");
    const counters: Record<string, number> = {};
    const broker = new TokenBroker(vault, fakeRefresh({}, counters));
    await assert.rejects(broker.accessTokenFor(a), ReconnectRequiredError);
    assert.ok(store.rawRows()[0]!.reconnectRequiredAt);
    // Subsequent calls fail fast on the flag — Google is not hammered again.
    const flagged = (await store.findById(userA.tenantId, a.id))!;
    await assert.rejects(broker.accessTokenFor(flagged), ReconnectRequiredError);
    assert.equal(counters["rt-dead"], 1);
  });
});

describe("memory-only access tokens", () => {
  it("access tokens never appear in the persisted rows", async () => {
    const a = await connect(userA, "sub-a", "rt-a");
    const broker = new TokenBroker(vault, fakeRefresh({ "rt-a": "at-memory-only" }));
    await broker.accessTokenFor(a);
    assert.ok(!JSON.stringify(store.rawRows()).includes("at-memory-only"));
  });

  it("no token value reaches console logs during refresh", async () => {
    const a = await connect(userA, "sub-a", "rt-hidden");
    const logged: string[] = [];
    const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    for (const k of Object.keys(orig) as (keyof typeof orig)[]) {
      console[k] = (...args: unknown[]) => logged.push(args.map(String).join(" "));
    }
    try {
      const broker = new TokenBroker(vault, fakeRefresh({ "rt-hidden": "at-hidden" }));
      await broker.accessTokenFor(a);
    } finally {
      Object.assign(console, orig);
    }
    const all = logged.join("\n");
    assert.ok(!all.includes("rt-hidden") && !all.includes("at-hidden"));
  });
});
