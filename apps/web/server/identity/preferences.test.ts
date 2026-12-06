/**
 * users.preferences (migration 0014) on the REAL local Postgres through the
 * runtime role (xaviour_app, NOBYPASSRLS, FORCE RLS) — exactly as the app runs.
 * Pins: an explicit choice round-trips; "auto" removes it; one tenant can never
 * read or change another tenant's preference; the shape guard rejects non-objects
 * and oversize values; migration 0014 added no policy and no grant; and no Google
 * scope was added for language (the sign-in / connect scope lists are unchanged).
 * Tenant prefix "t-pf-". Run: pnpm test:preferences
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool } from "pg";
import { getAppPool, withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "./index";
import { readLanguagePreference, writeLanguagePreference } from "./preferences";
import { resolveRequestLocale } from "../i18n/resolve";
import { SCOPES } from "../google/oauthConfig";

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
const A: AuthenticatedUser = { tenantId: "t-pf-alpha", userId: "u-pf-alpha", sessionId: "s" };
const B: AuthenticatedUser = { tenantId: "t-pf-beta", userId: "u-pf-beta", sessionId: "s" };

async function wipe(): Promise<void> {
  await admin.query(`DELETE FROM users WHERE tenant_id LIKE 't-pf-%'`);
  await admin.query(`DELETE FROM tenants WHERE id LIKE 't-pf-%'`);
}
async function seed(u: AuthenticatedUser): Promise<void> {
  await admin.query(`INSERT INTO tenants (id) VALUES ($1) ON CONFLICT DO NOTHING`, [u.tenantId]);
  await admin.query(`INSERT INTO users (tenant_id, id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [u.tenantId, u.userId]);
}
const stored = async (u: AuthenticatedUser) => (await admin.query(`SELECT preferences FROM users WHERE tenant_id=$1 AND id=$2`, [u.tenantId, u.userId])).rows[0]?.preferences;

before(wipe);
after(async () => { await wipe(); await admin.end(); await getAppPool().end().catch(() => undefined); });
beforeEach(async () => { await wipe(); await seed(A); await seed(B); });

describe("user language preference", () => {
  it("an explicit choice round-trips with exactly the allow-listed keys; Automatic removes it", async () => {
    assert.equal(await readLanguagePreference(A), null, "default is Automatic");
    await writeLanguagePreference(A, "es", "es-MX");
    assert.deepEqual(await stored(A), { locale: "es-MX", language: "es", languageSource: "explicit" });
    assert.deepEqual(await readLanguagePreference(A), { locale: "es-MX", language: "es", languageSource: "explicit" });
    await writeLanguagePreference(A, "auto", null);
    assert.deepEqual(await stored(A), {});
    assert.equal(await readLanguagePreference(A), null);
  });

  it("the explicit preference beats the browser in the one resolver", async () => {
    await writeLanguagePreference(A, "es", null);
    const r = await resolveRequestLocale(A, "en-US,en;q=0.9");
    assert.deepEqual([r.language, r.locale, r.source], ["es", "es-ES", "explicit"]);
  });

  it("tenant isolation: A can neither read nor change B's preference", async () => {
    await writeLanguagePreference(B, "en", "en-GB");
    const seenByA = await withTenantTransaction(A, async ({ client }) =>
      (await client.query(`SELECT preferences FROM users WHERE tenant_id = $1`, [B.tenantId])).rowCount);
    assert.equal(seenByA, 0, "B's row is invisible under A's tenant context");
    const changedByA = await withTenantTransaction(A, async ({ client }) =>
      (await client.query(`UPDATE users SET preferences = '{"language":"es"}'::jsonb WHERE tenant_id = $1`, [B.tenantId])).rowCount);
    assert.equal(changedByA, 0);
    // A caller that names B's user id from A's session writes nothing (the helper refuses loudly).
    await assert.rejects(writeLanguagePreference({ ...A, userId: B.userId }, "es", null), /user row not found/);
    assert.deepEqual(await stored(B), { locale: "en-GB", language: "en", languageSource: "explicit" }, "B unchanged");
    assert.equal(await readLanguagePreference({ ...A, userId: B.userId }), null);
  });

  it("without a tenant context the runtime role sees no preferences at all", async () => {
    await writeLanguagePreference(A, "es", null);
    const bare = await getAppPool().query(`SELECT preferences FROM users WHERE tenant_id LIKE 't-pf-%'`);
    assert.equal(bare.rowCount, 0);
  });

  it("the shape guard rejects non-objects and oversize values", async () => {
    await assert.rejects(admin.query(`UPDATE users SET preferences = '"es"'::jsonb WHERE tenant_id=$1`, [A.tenantId]), /users_preferences_shape/);
    await assert.rejects(admin.query(`UPDATE users SET preferences = jsonb_build_object('x', repeat('a', 2000)) WHERE tenant_id=$1`, [A.tenantId]), /users_preferences_shape/);
  });

  it("migration 0014 adds no policy and no grant: users keeps FORCE RLS with tenant_isolation only", async () => {
    const r = await admin.query(`SELECT relforcerowsecurity f, (SELECT array_agg(polname::text ORDER BY polname) FROM pg_policy WHERE polrelid='users'::regclass) p FROM pg_class WHERE relname='users'`);
    assert.equal(r.rows[0].f, true);
    assert.deepEqual(r.rows[0].p, ["tenant_isolation"]);
    const sql = readFileSync(new URL("../../db/migrations/0014_user_preferences.sql", import.meta.url), "utf8").replace(/--.*$/gm, "");
    assert.doesNotMatch(sql, /\b(GRANT|POLICY|BYPASSRLS|DISABLE ROW LEVEL SECURITY|NO FORCE)\b/i);
  });
});

describe("no new Google permission for language", () => {
  it("connect scopes are exactly openid, email, gmail.modify, calendar.events; sign-in stays openid email", () => {
    assert.deepEqual([...SCOPES], ["openid", "email", "https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/calendar.events"]);
    const signin = readFileSync(new URL("../google/signinFlow.ts", import.meta.url), "utf8");
    assert.match(signin, /const SIGNIN_SCOPES = \["openid", "email"\] as const;/);
    for (const f of ["../i18n/resolve.ts", "../i18n/mailboxLanguage.ts", "./preferences.ts", "../i18n/context.ts"]) {
      assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), "utf8"), /userinfo\.profile|people\.googleapis|\/auth\/profile|"profile"/, `${f} requests no profile data`);
    }
  });
});
