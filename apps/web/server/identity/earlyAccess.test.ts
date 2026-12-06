/**
 * Early Access capacity gate (migration 0013) on the REAL local Postgres, through the
 * runtime role (xaviour_app, NOBYPASSRLS) exactly as the sign-in callback calls it.
 * The table owner here is a non-superuser bound by FORCE RLS, as in production, so the
 * definer's own policies are the thing under test — not a superuser bypass.
 *
 * Tenant prefix: "t-ea" (suites run concurrently). Run: pnpm test:earlyaccess
 */
import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool } from "pg";
import { getAppPool, withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "./index";
import { admissionFor, admitEarlyAccess, earlyAccessCap } from "./earlyAccess";
import { identityIdsFor } from "./googleSignin";

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
const PREFIX = "t-ea-";

/** A distinct verified Google identity → its deterministic tenant/user (prefixed so cleanup is exact). */
function identity(n: number | string): AuthenticatedUser {
  const ids = identityIdsFor(`ea-sub-${n}`);
  return { tenantId: `${PREFIX}${ids.tenantId.slice(4)}`, userId: `u-${ids.tenantId.slice(4)}`, sessionId: "signin" };
}

async function wipe(): Promise<void> {
  await admin.query(`DELETE FROM early_access_admissions WHERE tenant_id LIKE $1`, [`${PREFIX}%`]);
  await admin.query(`DELETE FROM users WHERE tenant_id LIKE $1`, [`${PREFIX}%`]);
  await admin.query(`DELETE FROM tenants WHERE id LIKE $1`, [`${PREFIX}%`]);
}
/** Other suites' tenants also sit in the admissions table; the cap under test is relative to them. */
async function baseline(): Promise<number> {
  return Number((await admin.query(`SELECT count(*) FROM early_access_admissions`)).rows[0].count);
}
async function rows(tenantId: string): Promise<{ tenants: number; users: number; admissions: number }> {
  const r = await admin.query(
    `SELECT (SELECT count(*) FROM tenants WHERE id=$1) t, (SELECT count(*) FROM users WHERE tenant_id=$1) u, (SELECT count(*) FROM early_access_admissions WHERE tenant_id=$1) a`, [tenantId]);
  return { tenants: Number(r.rows[0].t), users: Number(r.rows[0].u), admissions: Number(r.rows[0].a) };
}

before(async () => { await wipe(); });
after(async () => { await wipe(); await admin.end(); await getAppPool().end().catch(() => undefined); });
beforeEach(async () => { await wipe(); delete process.env.XAVIOUR_EARLY_ACCESS_CAP; });

describe("early access cap", () => {
  it("reads the cap from the environment, defaults to 10, and never falls back to unlimited", () => {
    assert.equal(earlyAccessCap(), 10);
    process.env.XAVIOUR_EARLY_ACCESS_CAP = "0"; assert.equal(earlyAccessCap(), 0);
    process.env.XAVIOUR_EARLY_ACCESS_CAP = "7"; assert.equal(earlyAccessCap(), 7);
    process.env.XAVIOUR_EARLY_ACCESS_CAP = "lots"; assert.equal(earlyAccessCap(), 10);
    process.env.XAVIOUR_EARLY_ACCESS_CAP = "-1"; assert.equal(earlyAccessCap(), 10);
  });

  it("an existing (backfilled) user is admitted without creating anything, even when the cap is full", async () => {
    const u = identity("existing");
    await admin.query(`INSERT INTO tenants (id) VALUES ($1)`, [u.tenantId]);
    await admin.query(`INSERT INTO users (tenant_id, id) VALUES ($1,$2)`, [u.tenantId, u.userId]);
    await admin.query(`INSERT INTO early_access_admissions (tenant_id, source) VALUES ($1,'backfill')`, [u.tenantId]);
    const r = await admitEarlyAccess(u, { override: false, cap: 0 });
    assert.equal(r.admitted, true); assert.equal(r.created, false);
    assert.deepEqual(await rows(u.tenantId), { tenants: 1, users: 1, admissions: 1 });
  });

  it("new users 1..N are admitted up to the cap, user N+1 is refused with no tenant, no user row and nothing to session", async () => {
    const cap = (await baseline()) + 10;
    for (let i = 1; i <= 10; i++) {
      const u = identity(i);
      const r = await admitEarlyAccess(u, { override: false, cap });
      assert.equal(r.admitted, true, `user ${i} admitted`); assert.equal(r.created, true);
      assert.deepEqual(await rows(u.tenantId), { tenants: 1, users: 1, admissions: 1 });
    }
    const eleventh = identity(11);
    const r = await admitEarlyAccess(eleventh, { override: false, cap });
    assert.equal(r.admitted, false); assert.equal(r.created, false); assert.equal(r.admittedCount, cap);
    assert.deepEqual(await rows(eleventh.tenantId), { tenants: 0, users: 0, admissions: 0 }, "a refusal leaves nothing behind");
    // Returning user still works when full; a second try by the refused one is still refused.
    assert.equal((await admitEarlyAccess(identity(3), { override: false, cap })).admitted, true);
    assert.equal((await admitEarlyAccess(eleventh, { override: false, cap })).admitted, false);
  });

  it("two simultaneous sign-ups at the last place produce exactly one admitted user", async () => {
    const cap = (await baseline()) + 1;
    const a = identity("race-a"); const b = identity("race-b");
    const [ra, rb] = await Promise.all([admitEarlyAccess(a, { override: false, cap }), admitEarlyAccess(b, { override: false, cap })]);
    assert.equal([ra, rb].filter((r) => r.admitted).length, 1, "exactly one winner");
    const total = (await rows(a.tenantId)).tenants + (await rows(b.tenantId)).tenants;
    assert.equal(total, 1, "exactly one tenant created");
    assert.equal(await baseline(), cap, "the cap is never exceeded");
  });

  it("cap 0 closes sign-ups to new users; an existing user still gets in", async () => {
    const u = identity("closed");
    assert.equal((await admitEarlyAccess(u, { override: false, cap: 0 })).admitted, false);
    assert.deepEqual(await rows(u.tenantId), { tenants: 0, users: 0, admissions: 0 });
  });

  it("admissionFor: an invitation is permission, never an extra place; invite-only gives the uninvited cap 0", () => {
    const env = { XAVIOUR_EARLY_ACCESS_CAP: "20" };
    assert.deepEqual(admissionFor(true, env), { override: false, cap: 20 });
    assert.deepEqual(admissionFor(false, env), { override: false, cap: 20 });
    const only = { ...env, XAVIOUR_EARLY_ACCESS_INVITE_ONLY: "on" };
    assert.deepEqual(admissionFor(true, only), { override: false, cap: 20 });
    assert.deepEqual(admissionFor(false, only), { override: false, cap: 0 });
    assert.deepEqual(admissionFor(false, { ...env, XAVIOUR_EARLY_ACCESS_INVITE_ONLY: "true" }), { override: false, cap: 20 }, "only exactly on");
  });

  it("existing + invited + public never exceed the cap: invited people fill the last places, the next invited one is refused", async () => {
    const base = await baseline(), cap = base + 2;
    const only = { XAVIOUR_EARLY_ACCESS_CAP: String(cap), XAVIOUR_EARLY_ACCESS_INVITE_ONLY: "on" };
    assert.equal((await admitEarlyAccess(identity("walk-in"), admissionFor(false, only))).admitted, false, "uninvited: refused with places left");
    assert.deepEqual(await rows(identity("walk-in").tenantId), { tenants: 0, users: 0, admissions: 0 });
    assert.equal((await admitEarlyAccess(identity("inv-1"), admissionFor(true, only))).admitted, true);
    assert.equal((await admitEarlyAccess(identity("inv-2"), admissionFor(true, only))).admitted, true);
    assert.equal((await admitEarlyAccess(identity("inv-3"), admissionFor(true, only))).admitted, false, "invited, but no place left");
    assert.deepEqual(await rows(identity("inv-3").tenantId), { tenants: 0, users: 0, admissions: 0 });
    assert.equal(await baseline(), cap, "exactly the cap, no more");
    assert.equal((await admitEarlyAccess(identity("inv-1"), admissionFor(false, only))).admitted, true, "an admitted person always gets back in, invited or not");
    const again = await admitEarlyAccess(identity("inv-2"), admissionFor(true, only));
    assert.equal(again.created, false); assert.equal(await baseline(), cap, "the same person is never counted twice");
  });

  it("simultaneous invited sign-ups for the last place admit exactly one", async () => {
    const base = await baseline();
    const only = { XAVIOUR_EARLY_ACCESS_CAP: String(base + 1), XAVIOUR_EARLY_ACCESS_INVITE_ONLY: "on" };
    const res = await Promise.all([1, 2, 3, 4].map((n) => admitEarlyAccess(identity(`race-inv-${n}`), admissionFor(true, only))));
    assert.equal(res.filter((r) => r.admitted).length, 1);
    assert.equal(await baseline(), base + 1);
  });

  it("the runtime role can only see its own admission and can never write the table or admit another tenant", async () => {
    const a = identity("iso-a"); const b = identity("iso-b");
    const cap = (await baseline()) + 2;
    await admitEarlyAccess(a, { override: false, cap }); await admitEarlyAccess(b, { override: false, cap });
    const seenByA = await withTenantTransaction(a, async ({ client }) => (await client.query(`SELECT tenant_id FROM early_access_admissions`)).rows.map((r) => r.tenant_id));
    assert.deepEqual(seenByA, [a.tenantId]);
    await assert.rejects(withTenantTransaction(a, ({ client }) => client.query(`INSERT INTO early_access_admissions (tenant_id, source) VALUES ($1,'signup')`, [a.tenantId])), /permission denied/);
    await assert.rejects(withTenantTransaction(a, ({ client }) => client.query(`DELETE FROM early_access_admissions`)), /permission denied/);
    // The function refuses to admit a tenant other than the caller's own context.
    await assert.rejects(withTenantTransaction(a, ({ client }) => client.query(`SELECT * FROM early_access_admit($1,$2,$3,false)`, [b.tenantId, b.userId, 100])), /tenant context mismatch/);
    // Without any tenant context the function cannot be used at all.
    await assert.rejects(getAppPool().query(`SELECT * FROM early_access_admit($1,$2,$3,false)`, [identity("ctxless").tenantId, "u", 100]), /tenant context mismatch/);
  });
});
