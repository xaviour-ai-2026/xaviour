/**
 * user_feedback (migration 0015) on the REAL local Postgres through the runtime
 * role (xaviour_app, NOBYPASSRLS, FORCE RLS). Pins: a user can write feedback
 * only as themselves, can read only their own, can never update or delete it,
 * another tenant sees nothing, a spoofed tenant/user is refused by the database
 * itself, the per-user rate limit holds, and the table stores no email fields.
 * Tenant prefix "t-fb-". Run: pnpm test:feedbackpg
 */
import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool } from "pg";
import { getAppPool, withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "../identity";
import { FEEDBACK_PER_HOUR, FeedbackRateLimited, insertFeedback, type FeedbackRecord } from "./feedback";

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
const A: AuthenticatedUser = { tenantId: "t-fb-alpha", userId: "u-fb-alpha", sessionId: "s" };
const B: AuthenticatedUser = { tenantId: "t-fb-beta", userId: "u-fb-beta", sessionId: "s" };
const rec = (over: Partial<FeedbackRecord> = {}): FeedbackRecord => ({ type: "bug", message: "It broke", contextIncluded: true, section: "today", route: "/", locale: "en-IE", buildSha: "d34051b", clientPlatform: "desktop", browserFamily: "chrome", ...over });

async function wipe(): Promise<void> {
  await admin.query(`DELETE FROM user_feedback WHERE tenant_id LIKE 't-fb-%'`);
  await admin.query(`DELETE FROM users WHERE tenant_id LIKE 't-fb-%'`);
  await admin.query(`DELETE FROM tenants WHERE id LIKE 't-fb-%'`);
}
async function seed(u: AuthenticatedUser): Promise<void> {
  await admin.query(`INSERT INTO tenants (id) VALUES ($1) ON CONFLICT DO NOTHING`, [u.tenantId]);
  await admin.query(`INSERT INTO users (tenant_id, id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [u.tenantId, u.userId]);
}
const count = async (tenant: string) => Number((await admin.query(`SELECT count(*) FROM user_feedback WHERE tenant_id=$1`, [tenant])).rows[0].count);

before(wipe);
after(async () => { await wipe(); await admin.end(); await getAppPool().end().catch(() => undefined); });
beforeEach(async () => { await wipe(); await seed(A); await seed(B); });

describe("user_feedback isolation", () => {
  it("a user writes feedback as themselves and reads back only their own", async () => {
    const { id } = await insertFeedback(A, rec());
    await insertFeedback(B, rec({ message: "B's note" }));
    const row = (await admin.query(`SELECT tenant_id, user_id, type, message, status, section, locale FROM user_feedback WHERE id=$1`, [id])).rows[0];
    assert.deepEqual(row, { tenant_id: A.tenantId, user_id: A.userId, type: "bug", message: "It broke", status: "new", section: "today", locale: "en-IE" });
    const seenByA = await withTenantTransaction(A, async ({ client }) => (await client.query(`SELECT message FROM user_feedback`)).rows.map((r) => r.message));
    assert.deepEqual(seenByA, ["It broke"], "B's feedback is invisible to A");
  });
  it("another tenant can neither read, modify nor delete it; without a context nothing is visible", async () => {
    const { id } = await insertFeedback(A, rec());
    const seenByB = await withTenantTransaction(B, async ({ client }) => (await client.query(`SELECT count(*)::int n FROM user_feedback WHERE id=$1`, [id])).rows[0].n);
    assert.equal(seenByB, 0);
    await assert.rejects(withTenantTransaction(B, ({ client }) => client.query(`UPDATE user_feedback SET status='closed' WHERE id=$1`, [id])), /permission denied/);
    await assert.rejects(withTenantTransaction(A, ({ client }) => client.query(`UPDATE user_feedback SET message='edited' WHERE id=$1`, [id])), /permission denied/, "not even the author edits it");
    await assert.rejects(withTenantTransaction(B, ({ client }) => client.query(`DELETE FROM user_feedback WHERE id=$1`, [id])), /permission denied/);
    assert.equal((await getAppPool().query(`SELECT count(*)::int n FROM user_feedback`)).rows[0].n, 0);
    assert.equal(await count(A.tenantId), 1);
  });
  it("the database refuses a spoofed tenant or user even if the application tried", async () => {
    await assert.rejects(withTenantTransaction(A, ({ client }) => client.query(
      `INSERT INTO user_feedback (tenant_id, user_id, type, message) VALUES ($1,$2,'bug','spoof')`, [B.tenantId, B.userId])), /row-level security/);
    await assert.rejects(withTenantTransaction(A, ({ client }) => client.query(
      `INSERT INTO user_feedback (tenant_id, user_id, type, message) VALUES ($1,$2,'bug','spoof')`, [A.tenantId, "u-someone-else"])), /row-level security|foreign key/);
    assert.equal(await count(B.tenantId), 0);
  });
  it("the per-user rate limit holds", async () => {
    for (let i = 0; i < FEEDBACK_PER_HOUR; i++) await insertFeedback(A, rec({ message: `n${i}` }));
    await assert.rejects(insertFeedback(A, rec()), FeedbackRateLimited);
    await insertFeedback(B, rec()); // other users unaffected
  });
  it("the table has no place for email content, and the database enforces the allow-lists", async () => {
    const cols = (await admin.query(`SELECT column_name FROM information_schema.columns WHERE table_name='user_feedback' ORDER BY 1`)).rows.map((r) => r.column_name);
    for (const banned of ["subject", "body", "snippet", "email", "google_sub", "token", "prompt", "cookie"]) assert.ok(!cols.includes(banned), banned);
    await assert.rejects(insertFeedback(A, rec({ section: "inbox" as FeedbackRecord["section"] })), /check constraint/);
    await assert.rejects(insertFeedback(A, rec({ route: "/?q=secret" })), /check constraint/);
    await assert.rejects(insertFeedback(A, rec({ message: "x".repeat(2001) })), /check constraint/);
  });
  it("RLS is forced and the runtime role holds no UPDATE/DELETE grant", async () => {
    const r = await admin.query(`SELECT relforcerowsecurity f, has_table_privilege('xaviour_app','user_feedback','UPDATE') u, has_table_privilege('xaviour_app','user_feedback','DELETE') d FROM pg_class WHERE relname='user_feedback'`);
    assert.deepEqual(r.rows[0], { f: true, u: false, d: false });
  });
});
