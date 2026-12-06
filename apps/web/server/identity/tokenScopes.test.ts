/**
 * XAV-101: scoped bearer tokens. Pins the properties that make it safe to hand a token to another program:
 * the scope table refuses anything unlisted, resolveUser enforces it in one place, a token without `send` can never
 * reach a sending route, tokens cannot make or revoke tokens, and "Connect Lumen" mints, lists and revokes correctly.
 * In-memory store, no network, no database.
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { injectKekForTests } from "../crypto";
import { resolveUser, scopeDenied } from "./index";
import { authorizeDataRequest } from "./dataRouteAuth";
import { MemoryMobileSessionStore, MobileSessions, MOBILE_SESSION_TTL_MS, injectMobileSessionsForTests } from "./mobileSessions";
import { GRANTABLE, grantableScopes, holdsScope, routeNeed, scopesAllow } from "./tokenScopes";
import { LUMEN_CLIENT, MAX_ACTIVE, lumenTokensRoute } from "../vnext/lumenTokens";

const U = { tenantId: "t-1", userId: "u-1" }, OTHER = { tenantId: "t-1", userId: "u-2" };
const req = (method: string, path: string, token: string) => new Request(`https://x.test${path}`, { method, headers: { authorization: `Bearer ${token}` } });

describe("scope table (tokenScopes.ts)", () => {
  it("reading routes need read; Ask counts as reading", () => {
    for (const p of ["/api/vnext/situations", "/api/vnext/situations/sit-12", "/api/vnext/people", "/api/vnext/history", "/api/data", "/api/v1/mobile/situations", "/api/mobile/auth/session"]) assert.equal(routeNeed("GET", p), "read", p);
    assert.equal(routeNeed("POST", "/api/vnext/ask"), "read");
    // Review findings, 6 Dec 2026: nothing that reaches the whole mailbox or a full original email is open to a token,
    // and GET is an explicit list (an unknown or future GET route is closed).
    assert.equal(routeNeed("POST", "/api/vnext/ask/gmail"), "session");
    for (const g of ["/api/vnext/situations/sit-3/source/latest", "/api/vnext/consent", "/api/vnext/calibration", "/api/vnext/tidy/kept-out", "/api/vnext/something-new", "/api/vnext/situations/sit-3/anything"]) assert.equal(routeNeed("GET", g), "session", g);
    for (const g of ["/api/vnext/situations", "/api/vnext/situations/sit-3", "/api/vnext/day", "/api/vnext/people", "/api/vnext/history", "/api/vnext/memory"]) assert.equal(routeNeed("GET", g), "read", g);
  });
  it("deciding and correcting need act", () => {
    for (const p of ["/api/vnext/situations/sit-3/decision", "/api/vnext/situations/sit-3/correction", "/api/vnext/sync", "/api/vnext/memory/abc/pause", "/api/vnext/memory/abc/forget", "/api/vnext/tidy/archive-sender", "/api/vnext/compose"]) assert.equal(routeNeed("POST", p), "act", p);
  });
  it("anything that sends or writes a draft into the mailbox needs send", () => {
    for (const p of ["/api/vnext/compose/send", "/api/vnext/compose/prepare", "/api/vnext/situations/sit-3/reply-draft", "/api/vnext/situations/sit-3/follow-up", "/api/vnext/tidy/unsubscribe"]) assert.equal(routeNeed("POST", p), "send", p);
  });
  it("everything else needs a full session: token management, consent, sign-in codes, classic routes, unknown routes", () => {
    for (const [m, p] of [["GET", "/api/vnext/tokens"], ["POST", "/api/vnext/tokens"], ["POST", "/api/vnext/tokens/x/revoke"], ["POST", "/api/vnext/consent"], ["POST", "/api/vnext/enroll"],
      ["POST", "/api/vnext/situations/sit-3/code"], ["POST", "/api/data"], ["POST", "/api/actions/a1/execute"], ["POST", "/api/v1/voice/speak"], ["POST", "/api/v1/mobile/compose/send"],
      ["POST", "/api/vnext/some-future-route"], ["GET", "/api/some-future-route"], ["DELETE", "/api/vnext/situations"], ["PUT", "/api/data"]] as const) assert.equal(routeNeed(m, p), "session", `${m} ${p}`);
  });
  it("scopesAllow: null scopes = full session; a list is limited to what it names", () => {
    assert.equal(scopesAllow(null, "POST", "/api/vnext/compose/send"), true);
    assert.equal(scopesAllow(["read"], "GET", "/api/vnext/situations"), true);
    assert.equal(scopesAllow(["read"], "POST", "/api/vnext/situations/sit-1/decision"), false);
    assert.equal(scopesAllow(["read", "act"], "POST", "/api/vnext/situations/sit-1/decision"), true);
    assert.equal(scopesAllow(["read", "act"], "POST", "/api/vnext/compose/send"), false);
    assert.equal(scopesAllow(["read", "act", "send"], "POST", "/api/vnext/tokens"), false, "no scope reaches a session route");
    assert.equal(scopesAllow([], "GET", "/api/vnext/situations"), false);
  });
  it("only read and act can be granted in v1; send and unknown values are refused, not dropped", () => {
    assert.deepEqual([...GRANTABLE], ["read", "act"]);
    assert.deepEqual(grantableScopes(["act", "read"]), ["read", "act"]);
    assert.deepEqual(grantableScopes(["read"]), ["read"]);
    for (const bad of [["read", "send"], ["send"], ["admin"], [], "read", null, undefined, ["read", 1], ["read", "act", "read", "act"]]) assert.equal(grantableScopes(bad), null, JSON.stringify(bad));
  });
  it("holdsScope: a full session holds everything; a scoped caller only what it names", () => {
    assert.equal(holdsScope({}, "send"), true);
    assert.equal(holdsScope({ scopes: ["read", "act"] }, "send"), false);
    assert.equal(holdsScope({ scopes: ["read", "act"] }, "act"), true);
    assert.equal(holdsScope(null, "read"), false);
  });
});

describe("scoped tokens through resolveUser and Connect Lumen", () => {
  let store: MemoryMobileSessionStore, sessions: MobileSessions, now = Date.parse("2026-12-06T12:00:00Z");
  before(() => {
    injectKekForTests(randomBytes(32));
    store = new MemoryMobileSessionStore(); sessions = new MobileSessions(store, () => now);
    injectMobileSessionsForTests(sessions);
    delete process.env.XAVIOUR_IOS_OAUTH_CLIENT_ID;   // native sign-in off: app tokens must still work, full ones must not
  });
  after(() => injectMobileSessionsForTests(null));

  it("mint returns the token once, stores only its hash, with scopes, client and a 30-day life", async () => {
    const r = await lumenTokensRoute(U, "POST", "", { scopes: ["read", "act"] }, sessions);
    assert.equal(r.status, 200);
    const b = r.body as { token: string; id: string; scopes: string[]; expiresAt: string };
    assert.match(b.token, /^xms_[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(b.scopes, ["read", "act"]);
    assert.equal(Date.parse(b.expiresAt) - now, MOBILE_SESSION_TTL_MS);
    const row = store.rawRows().find((x) => x.id === b.id)!;
    assert.equal(row.client, LUMEN_CLIENT);
    assert.deepEqual(row.scopes, ["read", "act"]);
    assert.ok(!JSON.stringify(store.rawRows()).includes(b.token), "the token itself is never at rest");
  });

  it("a read+act token reads and acts, is refused on send and session routes, and says why", async () => {
    const { token } = (await lumenTokensRoute(U, "POST", "", { scopes: ["read", "act"] }, sessions)).body as { token: string };
    const ok = await resolveUser(req("GET", "/api/vnext/situations", token));
    assert.equal(ok?.userId, "u-1"); assert.deepEqual(ok?.scopes, ["read", "act"]);
    assert.ok(await resolveUser(req("POST", "/api/vnext/situations/sit-1/decision", token)));
    for (const [m, p] of [["POST", "/api/vnext/compose/send"], ["POST", "/api/vnext/situations/sit-1/reply-draft"], ["POST", "/api/vnext/tokens"], ["GET", "/api/vnext/tokens"], ["POST", "/api/data"], ["POST", "/api/actions/a/execute"], ["POST", "/api/vnext/situations/sit-1/code"]] as const) {
      const r = req(m, p, token);
      assert.equal(await resolveUser(r), null, `${m} ${p}`);
      assert.equal(scopeDenied(r), true, `${m} ${p} is a scope refusal`);
    }
  });

  it("a read-only token cannot act", async () => {
    const { token } = (await lumenTokensRoute(U, "POST", "", { scopes: ["read"] }, sessions)).body as { token: string };
    assert.ok(await resolveUser(req("GET", "/api/vnext/situations/sit-1", token)));
    assert.equal(await resolveUser(req("POST", "/api/vnext/situations/sit-1/decision", token)), null);
  });

  it("/api/data: GET answers a read token, POST says insufficient_scope (403), a dead token says 401", async () => {
    const { token } = (await lumenTokensRoute(U, "POST", "", { scopes: ["read"] }, sessions)).body as { token: string };
    const get = await authorizeDataRequest(req("GET", "/api/data", token), { mutation: false });
    assert.ok("user" in get);
    const post = await authorizeDataRequest(req("POST", "/api/data", token), { mutation: true });
    assert.ok("error" in post); assert.equal(post.error.status, 403);
    const dead = await authorizeDataRequest(req("GET", "/api/data", "xms_" + "A".repeat(43)), { mutation: false });
    assert.ok("error" in dead); assert.equal(dead.error.status, 401);
  });

  it("with native sign-in off, a full (unscoped) token does not resolve", async () => {
    const full = await sessions.mint(U);
    assert.equal(await resolveUser(req("GET", "/api/vnext/situations", full.token)), null);
  });

  it("list shows only the user's live Lumen tokens, never a token or hash; revoke kills one at once", async () => {
    const mine = new MobileSessions(new MemoryMobileSessionStore(), () => now);
    injectMobileSessionsForTests(mine);
    const a = (await lumenTokensRoute(U, "POST", "", { scopes: ["read"] }, mine)).body as { token: string; id: string };
    await lumenTokensRoute(OTHER, "POST", "", { scopes: ["read"] }, mine);
    await mine.mint(U);   // the phone's own session: not listed here, not revocable here
    const list = (await lumenTokensRoute(U, "GET", "", null, mine)).body as { tokens: Record<string, unknown>[]; max: number };
    assert.equal(list.tokens.length, 1); assert.equal(list.tokens[0]!.id, a.id); assert.equal(list.max, MAX_ACTIVE);
    assert.ok(!("token" in list.tokens[0]!) && !("tokenHash" in list.tokens[0]!));
    assert.equal((await lumenTokensRoute(OTHER, "POST", `/${a.id}/revoke`, {}, mine)).status, 404, "another user cannot revoke it");
    assert.ok(await resolveUser(req("GET", "/api/vnext/situations", a.token)));
    assert.equal((await lumenTokensRoute(U, "POST", `/${a.id}/revoke`, {}, mine)).status, 200);
    assert.equal(await resolveUser(req("GET", "/api/vnext/situations", a.token)), null, "revoked: dead at once");
    assert.equal((await lumenTokensRoute(U, "POST", `/${a.id}/revoke`, {}, mine)).status, 404, "already revoked");
    assert.equal(((await lumenTokensRoute(U, "GET", "", null, mine)).body as { tokens: unknown[] }).tokens.length, 0);
    assert.equal((await lumenTokensRoute(U, "POST", "/not-a-uuid/revoke", {}, mine)).status, 400);
    injectMobileSessionsForTests(sessions);
  });

  it("send cannot be requested, and there is a ceiling on live tokens", async () => {
    const mine = new MobileSessions(new MemoryMobileSessionStore(), () => now);
    assert.equal((await lumenTokensRoute(U, "POST", "", { scopes: ["read", "act", "send"] }, mine)).status, 400);
    assert.equal((await lumenTokensRoute(U, "POST", "", {}, mine)).status, 400);
    for (let i = 0; i < MAX_ACTIVE; i++) assert.equal((await lumenTokensRoute(U, "POST", "", { scopes: ["read"] }, mine)).status, 200);
    assert.equal((await lumenTokensRoute(U, "POST", "", { scopes: ["read"] }, mine)).status, 409);
  });

  it("an expired token stops resolving and leaves the list", async () => {
    const t = (await lumenTokensRoute(U, "POST", "", { scopes: ["read"] }, sessions)).body as { token: string; id: string };
    now += MOBILE_SESSION_TTL_MS + 1;
    assert.equal(await resolveUser(req("GET", "/api/vnext/situations", t.token)), null);
    assert.ok(!((await lumenTokensRoute(U, "GET", "", null, sessions)).body as { tokens: { id: string }[] }).tokens.some((x) => x.id === t.id));
  });
});

// Review finding, 6 Dec 2026: "Ask in Gmail" and "archive in Gmail on Done" are the owner's own consent. A connected
// app's token must never give or withdraw them, even holding `act` (the route itself is an `act` route).
describe("Gmail consent switches refuse a scoped token (briefPrefs.ts)", () => {
  it("answers 403 insufficient_scope before anything is stored", async () => {
    const { calibrationSave } = await import("../vnext/briefPrefs");
    const env = { XAVIOUR_VNEXT_BRIEF_PAGE: "on", XAVIOUR_VNEXT_BRIEF_USERS: "all", XAVIOUR_VNEXT_RECONCILE_USER: `${U.tenantId}:${U.userId}` } as unknown as NodeJS.ProcessEnv;
    const scoped = { ...U, scopes: ["read", "act"] } as never;
    for (const body of [{ askGmail: true }, { askGmail: false }, { follow: true }, { follow: false }]) {
      const r = await calibrationSave(scoped, body, env);
      assert.equal(r.status, 403, JSON.stringify(body));
      assert.deepEqual(r.body, { error: "insufficient_scope" });
    }
  });
});
