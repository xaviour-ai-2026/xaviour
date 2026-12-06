/**
 * The V4 canvas gate (server/vnext/v4.ts): /v4 and /v4/assets/* are served only to a signed-in user who has vNext access
 * AND an exact pair on XAVIOUR_VNEXT_V4_USERS. Everyone else gets 404 (signed out: 303 to /). The current canvas is not
 * involved. Run: node --import ./scripts/register-ts.mjs --test server/vnext/v4.test.ts
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { injectKekForTests } from "../crypto";
import { DEV_SESSION_COOKIE, getSessionProvider, mintDevSessionCookie, resolveUser } from "../identity";
import type { VnextDeps } from "./http";
import { handleV4Asset, handleV4Page, v4Pairs, V4_ASSETS } from "./v4";

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = "http://localhost:3000";
const T = "dev-tenant-1";
let cookieA = "", cookieB = "";
before(async () => { injectKekForTests(randomBytes(32)); cookieA = await mintDevSessionCookie("a"); cookieB = await mintDevSessionCookie("b"); });

/** Page-level deps only: V4 serves static files; no data is ever loaded here. */
function deps(env: Record<string, string>): VnextDeps {
  const fail = () => { throw new Error("V4 page routes must not load data"); };
  return { env, apiUser: resolveUser, pageUser: (r: Request) => getSessionProvider().fromCookieHeader(r.headers.get("cookie")), load: fail, sendPort: fail, journal: fail, prepare: fail, recovery: fail, sync: fail, now: Date.now, webDir: path.resolve(here, "../../../../vnext/web") } as unknown as VnextDeps;
}
const req = (url: string, who: "a" | "b" | null) => new Request(APP + url, { headers: who ? { cookie: `${DEV_SESSION_COOKIE}=${who === "a" ? cookieA : cookieB}` } : {} });
const BOTH = { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: `${T}:dev-user-a,${T}:dev-user-b` };

describe("V4 gate", () => {
  it("parses only exact tenant:user pairs", () => {
    assert.deepEqual([...v4Pairs({ XAVIOUR_VNEXT_V4_USERS: ` ${T}:dev-user-b, dev-user-a, *:*, ${T}:bad user ` })], [`${T}:dev-user-b`]);
    assert.equal(v4Pairs({}).size, 0);
  });
  it("is 404 for everyone when vNext is off or the V4 list is empty", async () => {
    for (const env of [{ XAVIOUR_VNEXT_V4_USERS: `${T}:dev-user-b` }, BOTH]) {
      assert.equal((await handleV4Page(req("/v4", "b"), deps(env))).status, 404);
      assert.equal((await handleV4Asset(req("/v4/assets/v4.js", "b"), "v4.js", deps(env))).status, 404);
    }
  });
  it("serves only a user with vNext access AND a V4 pair", async () => {
    const env = { ...BOTH, XAVIOUR_VNEXT_V4_USERS: `${T}:dev-user-b` };
    assert.equal((await handleV4Page(req("/v4", "a"), deps(env))).status, 404, "vNext user without a V4 pair");
    const noVnext = { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: `${T}:dev-user-a`, XAVIOUR_VNEXT_V4_USERS: `${T}:dev-user-b` };
    assert.equal((await handleV4Page(req("/v4", "b"), deps(noVnext))).status, 404, "V4 pair without vNext access");
    const ok = await handleV4Page(req("/v4", "b"), deps(env));
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "private, no-store");
    assert.match(ok.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    const html = await ok.text();
    assert.match(html, /data-session="\/api\/vnext\/session"/);
    for (const f of Object.keys(V4_ASSETS)) assert.ok(html.includes(`/v4/assets/${f}`), `asset path for ${f}`);
  });
  it("signed out: 303 to / (never the page)", async () => {
    const r = await handleV4Page(req("/v4", null), deps({ ...BOTH, XAVIOUR_VNEXT_V4_USERS: `${T}:dev-user-b` }));
    assert.equal(r.status, 303); assert.equal(r.headers.get("location"), "/");
  });
  it("assets: allow-listed names only, never traversal, never the current canvas files", async () => {
    const env = { ...BOTH, XAVIOUR_VNEXT_V4_USERS: `${T}:dev-user-b` };
    for (const f of Object.keys(V4_ASSETS)) assert.equal((await handleV4Asset(req(`/v4/assets/${f}`, "b"), f, deps(env))).status, 200, f);
    for (const f of ["../app.js", "app.js", "index.html", "..%2Fapp.js"]) assert.equal((await handleV4Asset(req(`/v4/assets/${f}`, "b"), f, deps(env))).status, 404, f);
    assert.equal((await handleV4Asset(req("/v4/assets/v4.js", null), "v4.js", deps(env))).status, 404);
  });
});

describe("reply sends are contained to the V4 rollout (26 Oct)", () => {
  it("only users on XAVIOUR_VNEXT_V4_USERS can send an approved reply; everyone else keeps 'nothing sent'; 'all' widens it on purpose", async () => {
    const { replySendsEnabled } = await import("./http");
    const me = { tenantId: "t-a", userId: "u-a", sessionId: "s" }, other = { tenantId: "t-b", userId: "u-b", sessionId: "s" };
    const env = { XAVIOUR_VNEXT_SENDS_ENABLED: "true", XAVIOUR_VNEXT_V4_USERS: "t-a:u-a" };
    assert.equal(replySendsEnabled(me, env), true);
    assert.equal(replySendsEnabled(other, env), false, "outside the V4 list: refused as SENDS_DISABLED, as today");
    assert.equal(replySendsEnabled(other, { ...env, XAVIOUR_VNEXT_REPLY_SENDS: "all" }), true);
    assert.equal(replySendsEnabled(me, { ...env, XAVIOUR_VNEXT_SENDS_ENABLED: "false" }), false, "the global switch still wins");
  });
});
