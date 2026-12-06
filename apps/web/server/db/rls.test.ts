/**
 * Phase 2 security gate: PostgreSQL-enforced tenant isolation.
 * Runs against the REAL local xaviour_local database: setup/teardown uses the
 * admin connection, every assertion of the boundary uses the RLS-bound
 * xaviour_app role — so these tests prove what Postgres enforces, not what
 * the application remembers to filter.
 */
import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool } from "pg";
import type { AuthenticatedUser } from "../identity";
import { injectPoolForTests, withTenantTransaction, TenantContextError } from "./index";
import { getStateStore } from "../state/stateStore";
import { PgGoogleAccountStore } from "../vault/pgStore";

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const APP_URL = process.env.XAVIOUR_LOCAL_APP_DATABASE_URL ?? "postgres://xaviour_app@localhost:5432/xaviour_local";

const TA = "t-test-a";
const TB = "t-test-b";
const userA: AuthenticatedUser = { tenantId: TA, userId: "u-test-a", sessionId: "s" };
const userB: AuthenticatedUser = { tenantId: TB, userId: "u-test-b", sessionId: "s" };

const admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
let accA = "";
let accB = "";

const PRODUCT_TABLES = [
  "pending_decisions", "decisions", "action_audit", "learned_rules",
  "sender_profiles", "message_refs", "sync_state", "actionable_states",
];

async function wipeTestTenants(): Promise<void> {
  for (const t of PRODUCT_TABLES) {
    await admin.query(`DELETE FROM ${t} WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  }
  await admin.query(`DELETE FROM google_accounts WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM users WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM tenants WHERE id IN ($1,$2)`, [TA, TB]);
}

before(async () => {
  await wipeTestTenants();
  for (const [t, u] of [[TA, "u-test-a"], [TB, "u-test-b"]] as const) {
    await admin.query(`INSERT INTO tenants (id) VALUES ($1)`, [t]);
    await admin.query(`INSERT INTO users (tenant_id, id) VALUES ($1,$2)`, [t, u]);
  }
  const mk = async (t: string, u: string, sub: string) => {
    const r = await admin.query(
      `INSERT INTO google_accounts (tenant_id, user_id, google_sub, email, encrypted_refresh_token, wrapped_dek,
         key_version, granted_scopes, connected_at)
       VALUES ($1,$2,$3,$4,'ct','dek',1,'{}',now()) RETURNING id`,
      [t, u, sub, `${sub}@example.com`],
    );
    return r.rows[0].id as string;
  };
  accA = await mk(TA, "u-test-a", "sub-test-a");
  accB = await mk(TB, "u-test-b", "sub-test-b");
});

after(async () => {
  await wipeTestTenants();
  await admin.end();
  injectPoolForTests(null);
});

beforeEach(() => injectPoolForTests(null)); // default app pool unless a test injects its own

const insertDecision = (user: AuthenticatedUser, entryId: string) =>
  withTenantTransaction(user, ({ client, tenantId, userId }) =>
    client.query(
      `INSERT INTO decisions (tenant_id, user_id, entry_id, message_id, proposed_action)
       VALUES ($1,$2,$3,'m1','archiveReference')
       ON CONFLICT (tenant_id, entry_id) DO NOTHING`,
      [tenantId, userId, entryId],
    ),
  );

describe("RLS tenant isolation (app role, forced policies)", () => {
  it("tenant A and B each read exactly their own rows", async () => {
    await insertDecision(userA, "e-a1");
    await insertDecision(userB, "e-b1");
    const a = await withTenantTransaction(userA, ({ client }) => client.query(`SELECT entry_id FROM decisions`));
    const b = await withTenantTransaction(userB, ({ client }) => client.query(`SELECT entry_id FROM decisions`));
    assert.deepEqual(a.rows.map((r) => r.entry_id), ["e-a1"]);
    assert.deepEqual(b.rows.map((r) => r.entry_id), ["e-b1"]);
  });

  it("A cannot UPDATE or DELETE B's rows (0 rows affected, no error path around RLS)", async () => {
    await insertDecision(userB, "e-b2");
    const upd = await withTenantTransaction(userA, ({ client }) =>
      client.query(`UPDATE decisions SET confidence = 'hacked' WHERE entry_id = 'e-b2'`),
    );
    const del = await withTenantTransaction(userA, ({ client }) =>
      client.query(`DELETE FROM decisions WHERE entry_id = 'e-b2'`),
    );
    assert.equal(upd.rowCount, 0);
    assert.equal(del.rowCount, 0);
    const still = await admin.query(`SELECT confidence FROM decisions WHERE tenant_id=$1 AND entry_id='e-b2'`, [TB]);
    assert.equal(still.rows[0].confidence, "");
  });

  it("A cannot INSERT a row claiming to belong to B (WITH CHECK)", async () => {
    await assert.rejects(
      withTenantTransaction(userA, ({ client }) =>
        client.query(
          `INSERT INTO decisions (tenant_id, user_id, entry_id, message_id, proposed_action)
           VALUES ($1,$2,'e-evil','m','archiveReference')`,
          [TB, "u-test-b"],
        ),
      ),
      /row-level security/,
    );
  });

  it("B cannot attach its row to A's google_account (composite FK + RLS)", async () => {
    await assert.rejects(
      withTenantTransaction(userB, ({ client }) =>
        client.query(
          `INSERT INTO decisions (tenant_id, user_id, google_account_id, entry_id, message_id, proposed_action)
           VALUES ($1,$2,$3,'e-cross','m','archiveReference')`,
          [TB, "u-test-b", accA],
        ),
      ),
      /foreign key|violates/,
    );
  });

  it("no tenant context → zero tenant rows (fails closed)", async () => {
    const bare = new Pool({ connectionString: APP_URL, max: 1 });
    try {
      for (const t of ["decisions", "google_accounts", "learned_rules"]) {
        const r = await bare.query(`SELECT count(*)::int AS n FROM ${t}`);
        assert.equal(r.rows[0].n, 0, `${t} leaked rows without context`);
      }
    } finally {
      await bare.end();
    }
  });

  it("invalid tenant context shape fails closed before any SQL", async () => {
    await assert.rejects(
      withTenantTransaction({ tenantId: "t'; DROP TABLE decisions;--", userId: "u", sessionId: "s" }, async () => {}),
      TenantContextError,
    );
  });
});

describe("pooled-connection context safety", () => {
  it("context is transaction-local: A then B on the SAME connection, then no context at all", async () => {
    const single = new Pool({ connectionString: APP_URL, max: 1 }); // forces reuse
    injectPoolForTests(single);
    try {
      await insertDecision(userA, "e-pool-a");
      const b = await withTenantTransaction(userB, ({ client }) => client.query(`SELECT entry_id FROM decisions`));
      assert.ok(!b.rows.some((r) => r.entry_id === "e-pool-a"), "B saw A's row via pooled connection");
      // After both transactions the same physical connection has NO context.
      const bare = await single.query(`SELECT count(*)::int AS n FROM decisions`);
      assert.equal(bare.rows[0].n, 0);
    } finally {
      injectPoolForTests(null);
      await single.end();
    }
  });

  it("rollback also clears context", async () => {
    const single = new Pool({ connectionString: APP_URL, max: 1 });
    injectPoolForTests(single);
    try {
      await assert.rejects(
        withTenantTransaction(userA, async () => {
          throw new Error("boom"); // forces ROLLBACK
        }),
      );
      const bare = await single.query(`SELECT count(*)::int AS n FROM decisions`);
      assert.equal(bare.rows[0].n, 0);
    } finally {
      injectPoolForTests(null);
      await single.end();
    }
  });
});

describe("repository isolation (PgStateStore over RLS)", () => {
  const entry = (id: string) => ({
    entryId: id, messageId: "m", threadId: "", family: "", subject: "s",
    proposedAction: "archiveReference", signals: [], confidence: "high" as const, recommendedAt: new Date().toISOString(),
  });

  it("ledger repository isolated", async () => {
    const sa = await getStateStore(userA, accA);
    const sb = await getStateStore(userB, accB);
    await sa.ledger.save([entry("led-a")]);
    await sb.ledger.save([entry("led-b")]);
    assert.deepEqual((await sa.ledger.load())?.map((e) => e.entryId), ["led-a"]);
    assert.deepEqual((await sb.ledger.load())?.map((e) => e.entryId), ["led-b"]);
  });

  it("audit repository isolated", async () => {
    const sa = await getStateStore(userA, accA);
    const sb = await getStateStore(userB, accB);
    const mk = (id: string) => ({
      auditId: id, at: new Date().toISOString(), action: "archiveReference", requestedBy: "user" as const,
      userConfirmed: true, requestedIds: ["m"], executedIds: ["m"], skippedIds: [], reversible: true,
    });
    await sa.audit.save([mk("aud-a") as never]);
    await sb.audit.save([mk("aud-b") as never]);
    assert.deepEqual((await sa.audit.load())?.map((e) => e.auditId), ["aud-a"]);
    assert.deepEqual((await sb.audit.load())?.map((e) => e.auditId), ["aud-b"]);
  });

  it("rules and pending repositories isolated", async () => {
    const sa = await getStateStore(userA, accA);
    const sb = await getStateStore(userB, accB);
    const rule = (id: string) => ({ ruleId: id, target: { kind: "sender", value: "x@y" }, verdict: "safe_noise", reason: "", origin: "", source: "", createdAt: new Date().toISOString() });
    await sa.rules.save([rule("rule-a") as never]);
    await sb.rules.save([rule("rule-b") as never]);
    assert.deepEqual((await sa.rules.load())?.map((r) => r.ruleId), ["rule-a"]);
    assert.deepEqual((await sb.rules.load())?.map((r) => r.ruleId), ["rule-b"]);

    const pend = (id: string) => ({ messageId: id, threadId: "", sender: "S", fromEmail: "s@x", subject: "sub", receivedAt: new Date().toISOString(), lane: "safe_noise", decision: { ok: true } });
    await sa.pending.save([pend("p-a") as never]);
    await sb.pending.save([pend("p-b") as never]);
    assert.deepEqual((await sa.pending.load())?.map((p) => p.messageId), ["p-a"]);
    assert.deepEqual((await sb.pending.load())?.map((p) => p.messageId), ["p-b"]);
  });

  it("google-account joins stay tenant-safe (vault store cross-tenant lookup → null)", async () => {
    const store = new PgGoogleAccountStore();
    assert.equal(await store.findById(TB, accA), null); // B cannot address A's account
    assert.ok(await store.findById(TA, accA));
  });
});
