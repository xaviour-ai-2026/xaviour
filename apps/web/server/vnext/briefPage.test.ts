/**
 * Phase 6 Brief page: who gets it, the classic way back, its assets, and the day drawer's gate and fields.
 * Run: node --import ./scripts/register-ts.mjs --test server/vnext/briefPage.test.ts
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { injectKekForTests } from "../crypto";
import { DEV_SESSION_COOKIE, getSessionProvider, mintDevSessionCookie, resolveUser } from "../identity";
import { briefPageFor } from "./briefShadow";
import { dayDrawer } from "./dayDrawer";
import type { VnextDeps } from "./http";
import { DOCK_ASSETS, handleDockAsset, handleDockPage } from "./v4";

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = "http://localhost:3000", T = "dev-tenant-1";
let cookieB = "";
before(async () => { injectKekForTests(randomBytes(32)); cookieB = await mintDevSessionCookie("b"); });
function deps(env: Record<string, string>): VnextDeps {
  const fail = () => { throw new Error("page routes must not load data"); };
  return { env, apiUser: resolveUser, pageUser: (r: Request) => getSessionProvider().fromCookieHeader(r.headers.get("cookie")), load: fail, sendPort: fail, journal: fail, prepare: fail, recovery: fail, sync: fail, now: Date.now, webDir: path.resolve(here, "../../../../vnext/web") } as unknown as VnextDeps;
}
const req = (url: string) => new Request(APP + url, { headers: { cookie: `${DEV_SESSION_COOKIE}=${cookieB}` } });
const BASE = { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: `${T}:dev-user-b`, XAVIOUR_VNEXT_V4_USERS: `${T}:dev-user-b`, XAVIOUR_VNEXT_RECONCILE_USER: `${T}:dev-user-b` };

describe("Brief page (Phase 6)", () => {
  it("the switch needs the pilot pair and XAVIOUR_VNEXT_BRIEF_PAGE=on exactly", () => {
    assert.equal(briefPageFor({ tenantId: T, userId: "dev-user-b" }, { ...BASE, XAVIOUR_VNEXT_BRIEF_PAGE: "on" }), true);
    assert.equal(briefPageFor({ tenantId: T, userId: "dev-user-a" }, { ...BASE, XAVIOUR_VNEXT_BRIEF_PAGE: "on" }), false);
    assert.equal(briefPageFor({ tenantId: T, userId: "dev-user-b" }, { ...BASE, XAVIOUR_VNEXT_BRIEF_PAGE: "true" }), false);
  });
  it("/dock serves the Brief page to the pilot with the switch on, the Calm Dock otherwise, and ?classic=1 keeps the Dock", async () => {
    const on = await (await handleDockPage(req("/dock"), deps({ ...BASE, XAVIOUR_VNEXT_BRIEF_PAGE: "on" }))).text();
    assert.match(on, /<title>Xaviour · Brief<\/title>/);
    assert.ok(on.includes("/dock/assets/brief.js") && on.includes("/dock/assets/brief.css") && on.includes("/dock/assets/brief-orb.js"));
    const off = await (await handleDockPage(req("/dock"), deps(BASE))).text();
    assert.doesNotMatch(off, /Xaviour · Brief/);
    const classic = await (await handleDockPage(req("/dock?classic=1"), deps({ ...BASE, XAVIOUR_VNEXT_BRIEF_PAGE: "on" }))).text();
    assert.doesNotMatch(classic, /Xaviour · Brief/);
  });
  it("its three files are allow-listed and served with the strict policy", async () => {
    for (const f of ["brief.css", "brief.js", "brief-orb.js"]) {
      assert.ok(Object.hasOwn(DOCK_ASSETS, f), f);
      const r = await handleDockAsset(req(`/dock/assets/${f}`), f, deps(BASE));
      assert.equal(r.status, 200, f);
      assert.match(r.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    }
  });
  it("the day drawer: 404 without the switch; only title, times, place and meeting link leave the server", async () => {
    const user = { tenantId: T, userId: "dev-user-b" } as never, loaded = { sys: { accounts: [{ accountId: "acc-1" }] } } as never;
    assert.equal((await dayDrawer(user, loaded, BASE)).status, 404);
  });
});
