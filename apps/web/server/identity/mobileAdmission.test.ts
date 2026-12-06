/**
 * iOS sign-in on the REAL Early Access gate (local Postgres, runtime role under FORCE RLS).
 *
 * Audit finding 2026-09-26: the iOS exchange checked only the allowlist and never
 * touched early_access_admissions. It now calls the same admitEarlyAccess as the
 * web callback. Pins: an admitted user always signs in (even when full), an
 * iOS-first user takes a seat, user #11 is refused with nothing stored, web and
 * iOS share one tenant per Google identity (never counted twice), and a web/iOS
 * race for the last place admits exactly one. Google is a fake fetch; the vault
 * is memory. Tenant prefix "t-ma-". Run: pnpm test:mobileadmission
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool } from "pg";
import { getAppPool } from "../db";
import { injectKekForTests, getTokenCipher } from "../crypto";
import { TokenVault } from "../vault";
import { MemoryGoogleAccountStore } from "../vault/store";
import { MobileExchangeFlow, expectedRedirectUri } from "../google/mobileOAuth";
import { admissionFor, admitEarlyAccess } from "./earlyAccess";
import { identityIdsFor } from "./googleSignin";
import type { AuthenticatedUser } from "./index";

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
const PREFIX = "t-ma-";
const IOS_CLIENT = "123456789012-testclientid.apps.googleusercontent.com";
const REDIRECT = expectedRedirectUri(IOS_CLIENT);
const NONCE = "n".repeat(24);
const input = { code: "4/0Agoodcode-abcdef", codeVerifier: "v".repeat(43), redirectUri: REDIRECT, nonce: NONCE };

/** Same deterministic derivation as production, prefixed so cleanup is exact. Web and iOS both use it. */
function ids(sub: string): { tenantId: string; userId: string } {
  const real = identityIdsFor(sub);
  return { tenantId: `${PREFIX}${real.tenantId.slice(4)}`, userId: `u-${real.tenantId.slice(4)}` };
}
const webUser = (sub: string): AuthenticatedUser => ({ ...ids(sub), sessionId: "signin" });

const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
function google(sub: string, email: string): typeof fetch {
  const claims = { iss: "https://accounts.google.com", aud: IOS_CLIENT, sub, email, email_verified: true, nonce: NONCE, exp: Math.floor(Date.now() / 1000) + 3600 };
  return (async () => Response.json({
    access_token: "at", expires_in: 3600, refresh_token: "rt",
    scope: "openid email https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar.events",
    id_token: `${b64url({ alg: "RS256" })}.${b64url(claims)}.sig`,
  })) as unknown as typeof fetch;
}

let vault: TokenVault;
let accounts: MemoryGoogleAccountStore;
/** The route's wiring, with the cap and the override list made explicit for the test. */
function ios(sub: string, email: string, cap: number, allowlist: string[] = [], inviteOnly = false) {
  return new MobileExchangeFlow({
    vault, clientId: IOS_CLIENT, fetchImpl: google(sub, email), identityIdsFor: ids,
    admit: async (user, verified) => admitEarlyAccess(user, admissionFor(allowlist.includes(verified), { XAVIOUR_EARLY_ACCESS_CAP: String(cap), XAVIOUR_EARLY_ACCESS_INVITE_ONLY: inviteOnly ? "on" : undefined })),
  }).exchange(input);
}

async function wipe(): Promise<void> {
  await admin.query(`DELETE FROM early_access_admissions WHERE tenant_id LIKE $1`, [`${PREFIX}%`]);
  await admin.query(`DELETE FROM users WHERE tenant_id LIKE $1`, [`${PREFIX}%`]);
  await admin.query(`DELETE FROM tenants WHERE id LIKE $1`, [`${PREFIX}%`]);
}
const admitted = async (): Promise<number> => Number((await admin.query(`SELECT count(*) FROM early_access_admissions`)).rows[0].count);
async function rows(tenantId: string): Promise<{ tenants: number; users: number; admissions: number }> {
  const r = await admin.query(
    `SELECT (SELECT count(*) FROM tenants WHERE id=$1) t, (SELECT count(*) FROM users WHERE tenant_id=$1) u, (SELECT count(*) FROM early_access_admissions WHERE tenant_id=$1) a`, [tenantId]);
  return { tenants: Number(r.rows[0].t), users: Number(r.rows[0].u), admissions: Number(r.rows[0].a) };
}

before(async () => { injectKekForTests(randomBytes(32)); await wipe(); });
after(async () => { await wipe(); await admin.end(); await getAppPool().end().catch(() => undefined); });
beforeEach(async () => {
  await wipe();
  accounts = new MemoryGoogleAccountStore();
  vault = new TokenVault(accounts, await getTokenCipher());
});

describe("iOS sign-in uses the web Early Access gate", () => {
  it("an already-admitted (web) user signs in on iOS even when the cap is full, and takes no second seat", async () => {
    const cap = (await admitted()) + 1;
    assert.equal((await admitEarlyAccess(webUser("existing"), { override: false, cap })).admitted, true);
    const before = await admitted();
    const r = await ios("existing", "existing@example.com", before); // cap == count: full
    assert.ok(r.ok, "returning user admitted on iOS");
    assert.deepEqual({ tenantId: r.user.tenantId, userId: r.user.userId }, ids("existing"), "same tenant as the web sign-in");
    assert.equal(await admitted(), before, "no extra seat consumed");
  });

  it("a new iOS-first user consumes a seat (source signup) and the same person on web does not count again", async () => {
    const start = await admitted();
    const r = await ios("iosfirst", "iosfirst@example.com", start + 5);
    assert.ok(r.ok);
    assert.equal(await admitted(), start + 1);
    const src = (await admin.query(`SELECT source FROM early_access_admissions WHERE tenant_id=$1`, [ids("iosfirst").tenantId])).rows[0].source;
    assert.equal(src, "signup");
    const web = await admitEarlyAccess(webUser("iosfirst"), { override: false, cap: start + 5 });
    assert.equal(web.admitted, true); assert.equal(web.created, false);
    assert.equal(await admitted(), start + 1, "web and iOS never count one person twice");
    assert.deepEqual(await rows(ids("iosfirst").tenantId), { tenants: 1, users: 1, admissions: 1 });
  });

  it("users 1..10 get in across web and iOS; user #11 on iOS is refused with no tenant, user, admission or vault row", async () => {
    const cap = (await admitted()) + 10;
    for (let i = 1; i <= 10; i++) {
      if (i % 2) assert.equal((await admitEarlyAccess(webUser(`n${i}`), { override: false, cap })).admitted, true, `web user ${i}`);
      else assert.ok((await ios(`n${i}`, `n${i}@example.com`, cap)).ok, `iOS user ${i}`);
    }
    const vaultRowsBefore = accounts.rawRows().length;
    const eleventh = await ios("n11", "n11@example.com", cap);
    assert.deepEqual(eleventh, { ok: false, failure: "not_admitted" });
    assert.deepEqual(await rows(ids("n11").tenantId), { tenants: 0, users: 0, admissions: 0 }, "a refusal leaves nothing behind");
    assert.equal(accounts.rawRows().length, vaultRowsBefore, "no refresh token stored for a refused identity");
    assert.equal(await admitted(), cap, "the cap is never exceeded");
    // Returning users (web-admitted and iOS-admitted) still sign in on iOS while full.
    assert.ok((await ios("n1", "n1@example.com", cap)).ok);
    assert.ok((await ios("n2", "n2@example.com", cap)).ok);
  });

  it("a simultaneous web and iOS sign-up for the last place admits exactly one", async () => {
    const cap = (await admitted()) + 1;
    const [web, phone] = await Promise.all([
      admitEarlyAccess(webUser("race-web"), { override: false, cap }),
      ios("race-ios", "race-ios@example.com", cap),
    ]);
    assert.equal([web.admitted, phone.ok].filter(Boolean).length, 1, "exactly one winner");
    const created = (await rows(ids("race-web").tenantId)).tenants + (await rows(ids("race-ios").tenantId)).tenants;
    assert.equal(created, 1, "exactly one tenant created");
    assert.equal(await admitted(), cap);
  });

  it("an invitation is never an extra place on iOS: an invited person is refused when full, nothing created", async () => {
    const cap = await admitted(); // full
    assert.deepEqual(await ios("vip", "vip@example.com", cap, ["vip@example.com"]), { ok: false, failure: "not_admitted" });
    assert.equal(await admitted(), cap);
  });

  it("invite-only on iOS: with places left an uninvited person is refused, an invited one takes a place (source signup)", async () => {
    const cap = (await admitted()) + 1;
    assert.deepEqual(await ios("walk-in", "walkin@example.com", cap, [], true), { ok: false, failure: "not_admitted" });
    assert.ok((await ios("guest", "guest@example.com", cap, ["guest@example.com"], true)).ok);
    const src = (await admin.query(`SELECT source FROM early_access_admissions WHERE tenant_id=$1`, [ids("guest").tenantId])).rows[0].source;
    assert.equal(src, "signup");
    assert.deepEqual(await ios("guest2", "guest2@example.com", cap, ["guest2@example.com"], true), { ok: false, failure: "not_admitted" }, "the cap still holds for invited people");
  });
});
