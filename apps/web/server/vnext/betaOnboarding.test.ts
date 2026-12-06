/**
 * Beta onboarding (td77, XAVIOUR_BETA_ONBOARDING=on): the root's routing (enrolled → Dock; not connected → Welcome +
 * the verified connect disclosure; reconnect; connected-not-enrolled → Join with the real seat count; full → Full +
 * waitlist), Dock for enrolled beta users without the V4 list, the sign-in destination, and that with the flag off
 * nothing changes. Run: node --import ./scripts/register-ts.mjs --test server/vnext/betaOnboarding.test.ts
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { injectKekForTests } from "../crypto";
import { DEV_SESSION_COOKIE, getSessionProvider, mintDevSessionCookie, resolveUser } from "../identity";
import { DATA_OAUTH_START, signinDestination } from "../identity/connectionState";
import type { GoogleConnectionState } from "../vault";
import { access } from "../../lib/i18n/en/access";
import type { VnextDeps } from "./http";
import { handleVnextPage } from "./httpPages";
import { handleDockPage, handleV4Asset, handleV4Page, V4_ASSETS } from "./v4";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(here, "../../../../vnext/web");
const APP = "http://localhost:3000";
const BETA = { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_BETA_CAP: "20" };
const ON = { ...BETA, XAVIOUR_BETA_ONBOARDING: "on" };
let cookieA = "";
before(async () => { injectKekForTests(randomBytes(32)); cookieA = await mintDevSessionCookie("a"); });
const get = (url: string, signedIn = true) => new Request(APP + url, { headers: signedIn ? { cookie: `${DEV_SESSION_COOKIE}=${cookieA}` } : {} });

/** Page deps with the beta's state stubbed: enrolment, seats used and the live connection. */
function deps(env: Record<string, string>, s: { enrolled?: boolean; seats?: number; conn?: GoogleConnectionState }): VnextDeps {
  return { env, apiUser: resolveUser, pageUser: (r: Request) => getSessionProvider().fromCookieHeader(r.headers.get("cookie")), webDir: WEB,
    enrolled: async () => s.enrolled === true, seatsUsed: async () => s.seats ?? 0, connection: async () => s.conn ?? "connected" } as unknown as VnextDeps;
}
const root = (env: Record<string, string>, s: Parameters<typeof deps>[1], url = "/") => handleVnextPage(get(url), deps(env, s), { root: true });

describe("root with beta onboarding on", () => {
  it("sends an enrolled user to Dock", async () => {
    const r = await root(ON, { enrolled: true });
    assert.equal(r.status, 303); assert.equal(r.headers.get("location"), "/dock");
  });
  it("shows Welcome + the verified connect disclosure to a user who never connected", async () => {
    const r = await root(ON, { conn: "never" }), html = await r.text();
    assert.equal(r.status, 200);
    assert.match(html, /Welcome to Xaviour\./);
    assert.ok(html.includes('href="/api/auth/google/start"'), "the button starts the existing data OAuth");
    assert.ok(html.includes(access.connect.titleConnect.replace("&", "&amp;")));
    for (const line of [...access.connect.canUse, ...access.connect.handled]) assert.ok(html.includes(line.replace(/&/g, "&amp;").replace(/'/g, "&#39;")), `verbatim: ${line}`);
    assert.ok(!/<script/i.test(html), "no script on the onboarding page");
    assert.match(r.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.equal(r.headers.get("cache-control"), "private, no-store");
  });
  it("shows the reconnect variant, and the generic error after a failed consent", async () => {
    const html = await (await root(ON, { conn: "reconnect_required" }, "/?connect=error")).text();
    assert.ok(html.includes(access.connect.titleReconnect.replace("&", "&amp;")));
    assert.ok(!html.includes("Welcome to Xaviour."), "no welcome for a returning user");
    assert.ok(html.includes(access.connect.error.replace(/’/g, "’")));
  });
  it("offers Join with the real seat count while places remain", async () => {
    const html = await (await root(ON, { conn: "connected", seats: 5 })).text();
    assert.match(html, /<b>15 of 20<\/b> free places left/);
    assert.ok(html.includes('action="/api/vnext/enroll"'), "the existing capped enrol form");
  });
  it("shows Full with the waitlist when all 20 seats are taken — no enrol form, the way back for a connected user", async () => {
    const html = await (await root(ON, { conn: "connected", seats: 20 })).text();
    assert.match(html, /Early access is full\./); assert.match(html, /All 20 free places/);
    assert.ok(html.includes("https://xaviour.ai/#access")); assert.ok(!html.includes("/api/vnext/enroll"));
    assert.ok(html.includes('href="/classic"'), "connected users keep the way into Xaviour");
  });
  it("checks seats BEFORE asking for Gmail: a full beta never shows the connect page", async () => {
    for (const conn of ["never", "reconnect_required"] as const) {
      const html = await (await root(ON, { conn, seats: 20 })).text();
      assert.match(html, /Early access is full\./);
      assert.ok(!html.includes("/api/auth/google/start"), `no consent link when full (${conn})`);
      assert.ok(!html.includes('href="/classic"'), "no app link for an account with no mailbox");
    }
  });
});

describe("with the flag off nothing changes", () => {
  it("an enrolled user still gets the canvas, a non-enrolled one the old enrol page", async () => {
    const canvas = await root(BETA, { enrolled: true });
    assert.equal(canvas.status, 200); assert.ok(!(await canvas.text()).includes("Welcome to Xaviour."));
    assert.match(await (await root(BETA, { conn: "never" })).text(), /Join the Xaviour early beta/);
  });
  it("sign-in sends a user without a grant straight to the data OAuth (today's flow)", () => {
    assert.equal(signinDestination("never", {}), DATA_OAUTH_START);
    assert.equal(signinDestination("reconnect_required", {}), DATA_OAUTH_START);
    assert.equal(signinDestination("connected", {}), "/");
  });
  it("/dock stays 404 without a V4 list", async () => {
    assert.equal((await handleDockPage(get("/dock"), deps(BETA, { enrolled: true }))).status, 404);
  });
});

describe("Dock and sign-in with the flag on", () => {
  it("keeps /v4 on the V4 list: an enrolled beta user gets 404 for the V4 canvas, but may load the API binding Dock uses", async () => {
    const env = { ...ON, XAVIOUR_VNEXT_V4_USERS: "dev-tenant-1:someone-else" };
    assert.equal((await handleV4Page(get("/v4"), deps(env, { enrolled: true }))).status, 404);
    assert.equal((await handleV4Asset(get("/v4/assets/v4-api.js"), "v4-api.js", deps(env, { enrolled: true }))).status, 200);
    for (const f of Object.keys(V4_ASSETS).filter((x) => x !== "v4-api.js")) assert.equal((await handleV4Asset(get(`/v4/assets/${f}`), f, deps(env, { enrolled: true }))).status, 404, f);
  });
  it("serves Dock to an enrolled beta user without the V4 list; a not-yet-enrolled user goes to /", async () => {
    assert.equal((await handleDockPage(get("/dock"), deps(ON, { enrolled: true }))).status, 200);
    const r = await handleDockPage(get("/dock"), deps(ON, { enrolled: false }));
    assert.equal(r.status, 303); assert.equal(r.headers.get("location"), "/");
  });
  it("sign-in sends a first-time or reconnecting user to / (Welcome) — the same OAuth starts from there", () => {
    assert.equal(signinDestination("never", { XAVIOUR_BETA_ONBOARDING: "on" }), "/");
    assert.equal(signinDestination("reconnect_required", { XAVIOUR_BETA_ONBOARDING: "on" }), "/");
  });
  it("the admission caps are not the flag's business: beta closed still means /classic", async () => {
    const r = await root({ XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_BETA_ONBOARDING: "on" }, { conn: "never" });
    assert.equal(r.status, 303); assert.equal(r.headers.get("location"), "/classic");
  });
});
