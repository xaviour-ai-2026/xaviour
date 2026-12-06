/**
 * Postgres gate for mobile_sessions: what the RLS-bound `xaviour_app` role can
 * and cannot see. Runs against the REAL local xaviour_local database like
 * rls.test.ts. Proves: the hash lookup admits exactly one row without a
 * tenant context, a wrong hash sees nothing, tenant B's context cannot read
 * or revoke tenant A's sessions, and revocation/expiry fail closed.
 */
import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool } from "pg";
import { injectPoolForTests, withTenantContext } from "../db";
import { MobileSessions, hashToken } from "./mobileSessions";
import { PgMobileSessionStore } from "./mobileSessionsPg";

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const APP_URL = process.env.XAVIOUR_LOCAL_APP_DATABASE_URL ?? "postgres://xaviour_app@localhost:5432/xaviour_local";

const TA = "t-mob-a";
const TB = "t-mob-b";
const admin = new Pool({ connectionString: ADMIN_URL, max: 2 });

async function wipe(): Promise<void> {
  await admin.query("DELETE FROM mobile_sessions WHERE tenant_id IN ($1,$2)", [TA, TB]);
  await admin.query("DELETE FROM users WHERE tenant_id IN ($1,$2)", [TA, TB]);
  await admin.query("DELETE FROM tenants WHERE id IN ($1,$2)", [TA, TB]);
}

describe("mobile_sessions under RLS (local Postgres)", () => {
  let store: PgMobileSessionStore;
  let sessions: MobileSessions;
  let now = Date.now();

  before(async () => {
    await wipe();
    for (const t of [TA, TB]) {
      await admin.query("INSERT INTO tenants (id) VALUES ($1) ON CONFLICT DO NOTHING", [t]);
      await admin.query("INSERT INTO users (tenant_id, id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [t, `u-${t}`]);
    }
    injectPoolForTests(new Pool({ connectionString: APP_URL, max: 2 }));
    store = new PgMobileSessionStore();
    sessions = new MobileSessions(store, () => now);
  });

  beforeEach(async () => {
    await admin.query("DELETE FROM mobile_sessions WHERE tenant_id IN ($1,$2)", [TA, TB]);
    now = Date.now();
  });

  after(async () => {
    await wipe();
    await admin.end();
    injectPoolForTests(null);
  });

  it("stores only the hash and resolves by hash without a tenant context", async () => {
    const s = await sessions.mint({ tenantId: TA, userId: `u-${TA}` });
    const raw = await admin.query("SELECT token_hash FROM mobile_sessions WHERE tenant_id = $1", [TA]);
    assert.equal(raw.rows[0].token_hash, hashToken(s.token));
    const user = await sessions.resolve(s.token);
    assert.equal(user?.tenantId, TA);
    assert.equal(user?.userId, `u-${TA}`);
  });

  it("a wrong hash sees no row, and a tenant context cannot read another tenant's sessions", async () => {
    const a = await sessions.mint({ tenantId: TA, userId: `u-${TA}` });
    assert.equal(await store.findByTokenHash(hashToken("xms_not-the-token")), null);
    const fromB = await withTenantContext(TB, (c) => c.query("SELECT id FROM mobile_sessions WHERE token_hash = $1", [hashToken(a.token)]));
    assert.equal(fromB.rowCount, 0, "tenant B cannot see tenant A's session");
    const fromA = await withTenantContext(TA, (c) => c.query("SELECT id FROM mobile_sessions WHERE token_hash = $1", [hashToken(a.token)]));
    assert.equal(fromA.rowCount, 1);
  });

  it("tenant B cannot revoke tenant A's session; A's own revocation fails closed", async () => {
    const a = await sessions.mint({ tenantId: TA, userId: `u-${TA}` });
    const rowId = (await admin.query("SELECT id FROM mobile_sessions WHERE token_hash = $1", [hashToken(a.token)])).rows[0].id;
    await store.revoke(TB, rowId); // RLS: zero rows updated
    assert.ok(await sessions.resolve(a.token), "still live after a cross-tenant revoke attempt");
    assert.equal(await sessions.revoke(a.token), true);
    assert.equal(await sessions.resolve(a.token), null);
  });

  it("expiry fails closed", async () => {
    const a = await sessions.mint({ tenantId: TA, userId: `u-${TA}` });
    now += 31 * 24 * 60 * 60 * 1000;
    assert.equal(await sessions.resolve(a.token), null);
  });

  // XAV-101 (migration 0031): scopes at rest, the owner's list, owner-only revocation, and the database's own check.
  it("scopes round-trip; a full session stays NULL; list and revoke are the owner's only", async () => {
    const me = { tenantId: TA, userId: `u-${TA}` };
    const app = await sessions.mint(me, "lumen", ["read", "act"]);
    const phone = await sessions.mint(me);
    assert.deepEqual((await sessions.resolve(app.token))?.scopes, ["read", "act"]);
    assert.equal((await sessions.resolve(phone.token))?.scopes, undefined);
    const raw = await admin.query("SELECT client, scopes FROM mobile_sessions WHERE tenant_id = $1 ORDER BY client", [TA]);
    assert.deepEqual(raw.rows, [{ client: "ios", scopes: null }, { client: "lumen", scopes: ["read", "act"] }]);
    const list = await sessions.listActive(me, "lumen");
    assert.deepEqual(list.map((t) => t.id), [app.sessionId]);
    assert.ok(!("tokenHash" in list[0]!));
    assert.equal(await sessions.revokeById({ tenantId: TB, userId: `u-${TB}` }, app.sessionId), false, "another tenant: nothing revoked");
    assert.equal(await sessions.revokeById({ tenantId: TA, userId: "u-someone-else" }, app.sessionId), false, "another user: nothing revoked");
    assert.ok(await sessions.resolve(app.token));
    assert.equal(await sessions.revokeById(me, app.sessionId), true);
    assert.equal(await sessions.resolve(app.token), null);
    assert.deepEqual(await sessions.listActive(me, "lumen"), []);
  });

  it("the database refuses an unknown or empty scope list", async () => {
    const me = { tenantId: TA, userId: `u-${TA}` };
    await assert.rejects(sessions.mint(me, "lumen", ["read", "admin"]), /mobile_sessions_scopes_known/);
    await assert.rejects(sessions.mint(me, "lumen", []), /mobile_sessions_scopes_known/);
  });
});
