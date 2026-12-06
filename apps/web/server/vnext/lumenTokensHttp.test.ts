/**
 * XAV-101 at the HTTP boundary (/api/vnext/*): "Connect Lumen" answers only a signed-in browser, an app token that
 * steps outside its scopes gets 403 "insufficient_scope" (not "no session"), and a dead token still gets 401.
 * The scope rules themselves are pinned in server/identity/tokenScopes.test.ts.
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { injectKekForTests } from "../crypto";
import { resolveUser, type AuthenticatedUser } from "../identity";
import { MemoryMobileSessionStore, MobileSessions, injectMobileSessionsForTests } from "../identity/mobileSessions";
import { handleVnextApi, type VnextDeps } from "./http";

const USER: AuthenticatedUser = { tenantId: "t-l", userId: "u-l", sessionId: "s-l" };
const env = { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: "t-l:u-l" };
const never = async () => { throw new Error("must not be reached"); };
/** Deps for routes answered before any state is loaded. `browser` = the request carries the session cookie. */
const deps = (apiUser: VnextDeps["apiUser"], browser: boolean) => ({ env, apiUser, pageUser: async () => (browser ? USER : null), load: never, now: () => Date.now() }) as unknown as VnextDeps;
const req = (method: string, path: string, body?: unknown, token?: string) => new Request(`http://localhost:3000${path}`, { method,
  headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : { origin: "http://localhost:3000" }) }, body: body !== undefined ? JSON.stringify(body) : undefined });

describe("Connect Lumen over /api/vnext/tokens", () => {
  let sessions: MobileSessions;
  before(() => { injectKekForTests(randomBytes(32)); sessions = new MobileSessions(new MemoryMobileSessionStore()); injectMobileSessionsForTests(sessions); });
  after(() => injectMobileSessionsForTests(null));

  it("a signed-in browser mints a token, sees it listed without the token, and revokes it", async () => {
    const d = deps(async () => USER, true);
    const made = await handleVnextApi(req("POST", "/api/vnext/tokens", { scopes: ["read", "act"] }), d);
    assert.equal(made.status, 200);
    const m = (await made.json()) as { token: string; id: string };
    assert.match(m.token, /^xms_/);
    const list = (await (await handleVnextApi(req("GET", "/api/vnext/tokens"), d)).json()) as { tokens: { id: string }[] };
    assert.deepEqual(list.tokens.map((t) => t.id), [m.id]);
    assert.ok(!JSON.stringify(list).includes(m.token));
    assert.equal((await handleVnextApi(req("POST", `/api/vnext/tokens/${m.id}/revoke`, {}), d)).status, 200);
    assert.equal(await sessions.resolve(m.token), null);
  });

  it("a caller without the browser cookie (the phone's session, or anything else) cannot manage tokens", async () => {
    const d = deps(async () => USER, false);
    for (const r of [req("GET", "/api/vnext/tokens"), req("POST", "/api/vnext/tokens", { scopes: ["read"] })]) {
      const res = await handleVnextApi(r, d);
      assert.equal(res.status, 403); assert.equal(((await res.json()) as { error: string }).error, "browser_session_required");
    }
  });

  it("an app token outside its scopes gets 403 insufficient_scope; a dead token gets 401", async () => {
    const { token } = await sessions.mint(USER, "lumen", ["read", "act"]);
    const d = deps(resolveUser, false);
    for (const [method, path, body] of [["POST", "/api/vnext/compose/send", {}], ["POST", "/api/vnext/tokens", { scopes: ["read"] }], ["GET", "/api/vnext/tokens", undefined], ["POST", "/api/vnext/consent", { accept: true }]] as const) {
      const res = await handleVnextApi(req(method, path, body, token), d);
      assert.equal(res.status, 403, `${method} ${path}`); assert.equal(((await res.json()) as { error: string }).error, "insufficient_scope");
    }
    assert.equal((await handleVnextApi(req("GET", "/api/vnext/situations", undefined, "xms_" + "B".repeat(43)), d)).status, 401);
  });
});
