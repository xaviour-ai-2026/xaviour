/**
 * Review persistence (migration 0009, 2026-09-06): the card id and the
 * resolved state of a pending decision survive a Postgres round-trip — so a
 * task restart neither loses ids (every verdict → "not found") nor resurrects
 * resolved cards. Real local database, real RLS role, like rls.test.ts.
 */
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import type { AuthenticatedUser } from "../identity";
import { injectPoolForTests, withTenantTransaction } from "../db";
import { getStateStore } from "./stateStore";
import { PendingQueue, groupPending, toReviewItem, type PendingDecision } from "../pipeline/pendingDecisions";

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const TA = "t-pend-a"; const TB = "t-pend-b";
const userA: AuthenticatedUser = { tenantId: TA, userId: "u-pend-a", sessionId: "s" };
const userB: AuthenticatedUser = { tenantId: TB, userId: "u-pend-b", sessionId: "s" };
const admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
let accA = ""; let accB = "";

const decision = { messageId: "m", proposedLane: "safe_noise", confidence: "uncertain", destination: "review_uncertain", semantic: { senderType: "bulk", sector: "general", intent: "marketing", relationship: "none", lifecycle: "stale", risk: "uncertain", ageDays: 9, evidence: [] }, signals: [], supporting: 2, opposing: 1, summary: "Uncertain — 2 supporting, 1 opposing → Review" };
const item = (messageId: string): Omit<PendingDecision, "pendingId" | "createdAt"> => ({ messageId, threadId: `t-${messageId}`, sender: "Brand", fromEmail: "news@brand.example", subject: `Sale ${messageId}`, receivedAt: "2026-09-01T10:00:00.000Z", lane: "safe_noise", decision: { ...decision, messageId } as PendingDecision["decision"] });

async function wipe(): Promise<void> {
  await admin.query(`DELETE FROM pending_decisions WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM google_accounts WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM users WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM tenants WHERE id IN ($1,$2)`, [TA, TB]);
}
before(async () => {
  await wipe();
  for (const [t, u] of [[TA, "u-pend-a"], [TB, "u-pend-b"]] as const) { await admin.query(`INSERT INTO tenants (id) VALUES ($1)`, [t]); await admin.query(`INSERT INTO users (tenant_id, id) VALUES ($1,$2)`, [t, u]); }
  const mk = async (t: string, u: string, sub: string) => (await admin.query(`INSERT INTO google_accounts (tenant_id, user_id, google_sub, email, encrypted_refresh_token, wrapped_dek, key_version, granted_scopes, connected_at) VALUES ($1,$2,$3,$4,'ct','dek',1,'{}',now()) RETURNING id`, [t, u, sub, `${sub}@example.com`])).rows[0].id as string;
  accA = await mk(TA, "u-pend-a", "sub-pend-a"); accB = await mk(TB, "u-pend-b", "sub-pend-b");
});
after(async () => { await wipe(); await admin.end(); injectPoolForTests(null); });

/** "Restart": a fresh env loads the queue from Postgres — nothing carried over in memory. */
async function restart(user: AuthenticatedUser, acc: string): Promise<PendingQueue> {
  const store = await getStateStore(user, acc);
  return new PendingQueue(store.pending, (await store.pending.load()) ?? []);
}

describe("Review persistence across restarts (Postgres)", () => {
  it("the Review card id survives the DB round-trip and an unresolved item comes back with the same id", async () => {
    const store = await getStateStore(userA, accA);
    const q = new PendingQueue(store.pending, []);
    const [added] = q.addPending([item("a1"), item("a2")]);
    assert.equal(added!.pendingId, "pend-a1");
    await q.flush();
    const q2 = await restart(userA, accA);
    const open = q2.listOpen();
    assert.deepEqual(open.map((p) => p.pendingId).sort(), ["pend-a1", "pend-a2"]);
    assert.ok(open.every((p) => p.createdAt));
    // The card the UI renders carries the same id the server will look up.
    assert.equal(toReviewItem(open[0]!).reviewId, "pend-a1");
    assert.equal(groupPending(open)[0]!.head.pendingId, "pend-a1");
  });

  it("a resolved item stays resolved after restart (never resurrects as open) and keeps its resolution", async () => {
    const q = await restart(userA, accA);
    assert.ok(q.resolve("pend-a1", "keep_inbox (Keep these)"));
    await q.flush();
    const q2 = await restart(userA, accA);
    assert.deepEqual(q2.listOpen().map((p) => p.pendingId), ["pend-a2"]);
    const row = await admin.query(`SELECT resolved_at, resolution FROM pending_decisions WHERE tenant_id=$1 AND pending_id='pend-a1'`, [TA]);
    assert.ok(row.rows[0]!.resolved_at instanceof Date);
    assert.equal(row.rows[0]!.resolution, "keep_inbox (Keep these)");
    // Resolving again after the restart still finds it by id (no "not found").
    assert.equal(q2.resolve("pend-a1", "again")?.pendingId, "pend-a1");
    // A re-proposal of the same message is deduplicated against the resolved record — no second card.
    assert.equal(q2.addPending([item("a1")]).length, 0);
  });

  it("cross-tenant: tenant B can neither read nor resolve tenant A's Review ids", async () => {
    const qB = await restart(userB, accB);
    assert.equal(qB.listOpen().length, 0);
    assert.equal(qB.resolve("pend-a2", "hijack"), null);
    // Even a direct write under B's tenant context cannot touch A's row (RLS + tenant-scoped statements).
    const upd = await withTenantTransaction(userB, ({ client }) => client.query(`UPDATE pending_decisions SET resolved_at=now(), resolution='hijack' WHERE pending_id='pend-a2'`));
    assert.equal(upd.rowCount, 0);
    const still = await admin.query(`SELECT resolved_at FROM pending_decisions WHERE tenant_id=$1 AND pending_id='pend-a2'`, [TA]);
    assert.equal(still.rows[0]!.resolved_at, null);
    // B's own save (full-set semantics) only ever deletes B's rows.
    await qB.addPending([item("b1")]); await qB.flush();
    const a = await admin.query(`SELECT count(*)::int AS n FROM pending_decisions WHERE tenant_id=$1`, [TA]);
    assert.equal(a.rows[0]!.n, 2);
  });
});
