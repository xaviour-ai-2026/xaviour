/**
 * Migration 0022 (vnext_sent_lookups) with the real store code on the LOCAL database, inside transactions that are
 * always rolled back (nothing is applied). As the runtime role under FORCE RLS: the answers round-trip through
 * PgStateStore, change the fingerprint, are invisible to another user of the tenant, cannot be written for them and
 * cannot be deleted; without 0022 the store reports no lookup cache at all (the app then never looks anything up).
 * Skipped, loudly, when the local database is not reachable.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { PgStateStore } from "../../src/state/pgStateStore.ts";
import type { Session } from "../../src/types.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const URL_ = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const migration = (f: string) => readFileSync(path.join(here, "../../../apps/web/db/migrations", f), "utf8");
const A: Session = { tenantId: "t-sl-1", userId: "u-sl-a" }, B: Session = { tenantId: "t-sl-1", userId: "u-sl-b" };

test("0022 Sent lookups round trip under user-level RLS; without 0022 there is no cache (rolled back)", async (t) => {
  const u = new URL(URL_);
  if (!["localhost", "127.0.0.1", "::1"].includes(u.hostname) || u.pathname !== "/xaviour_local") throw new Error("local xaviour_local only");
  const c = new pg.Client({ connectionString: URL_ });
  try { await c.connect(); } catch { t.skip("local database not reachable"); return; }
  const as = async (s: Session) => {
    await c.query("RESET ROLE"); await c.query("SET LOCAL ROLE xaviour_app");
    await c.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)", [s.tenantId, s.userId]);
  };
  const seed = async () => {
    await c.query("INSERT INTO tenants (id) VALUES ('t-sl-1')");
    for (const s of [A, B]) await c.query("INSERT INTO users (tenant_id, id) VALUES ($1, $2)", [s.tenantId, s.userId]);
  };
  // The other Postgres suites apply 0017 in their own transactions at the same time (node runs test files in
  // parallel): a deadlock between two schema applies is retried, never reported as a failure of this file.
  try {
    for (let attempt = 1; ; attempt++) {
      try { await body(); break; }
      catch (err) { await c.query("ROLLBACK").catch(() => {}); if ((err as { code?: string }).code !== "40P01" || attempt >= 4) throw err; }
    }
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    await c.end();
  }
  async function body() {
    // Without 0022: the store says "no cache", and nothing fails.
    await c.query("BEGIN");
    await c.query(migration("0017_vnext_state.sql"));
    if ((await c.query("SELECT to_regclass('public.vnext_sent_lookups') IS NOT NULL AS ok")).rows[0].ok) { t.skip("vnext_sent_lookups already exists in the local database"); return; }
    await seed();
    await as(A);
    assert.equal(await new PgStateStore(c, A).loadSentLookups(), undefined);
    await new PgStateStore(c, A).saveSentLookups([{ address: "x@y.example", wrote: true, checkedAt: new Date().toISOString() }]); // a no-op, never an error
    // With 0022, in the same (rolled back) transaction.
    await c.query("RESET ROLE");
    await c.query(migration("0022_vnext_sent_lookups.sql"));
    await c.query(migration("0022_vnext_sent_lookups.sql")); // idempotent
    await as(A);
    const store = new PgStateStore(c, A);
    assert.deepEqual(await store.loadSentLookups(), []);
    const before = await store.fingerprint();
    const at = "2026-11-05T09:00:00.000Z";
    await store.saveSentLookups([{ address: "Nora@Harbourline.example", wrote: true, checkedAt: at }, { address: "tom@growthly.example", wrote: false, checkedAt: at }, { address: "bad address", wrote: true, checkedAt: at }]);
    await store.saveSentLookups([{ address: "tom@growthly.example", wrote: true, checkedAt: "2026-11-06T09:00:00.000Z" }]); // a newer answer replaces it
    assert.deepEqual((await store.loadSentLookups())!.map((r) => [r.address, r.wrote, r.checkedAt]).sort(), [["nora@harbourline.example", true, at], ["tom@growthly.example", true, "2026-11-06T09:00:00.000Z"]]);
    assert.notEqual(await store.fingerprint(), before, "a new answer makes other tasks rebuild");
    assert.equal((await store.loadUserState()).sentLookups!.length, 2);
    // Another user of the same tenant: sees none, cannot write as A, and the runtime role can delete nothing.
    await as(B);
    assert.deepEqual(await new PgStateStore(c, B).loadSentLookups(), []);
    await c.query("SAVEPOINT s1");
    await assert.rejects(c.query("INSERT INTO vnext_sent_lookups (tenant_id, user_id, address, wrote) VALUES ($1, $2, 'z@y.example', true)", [A.tenantId, A.userId]), /row-level security/);
    await c.query("ROLLBACK TO SAVEPOINT s1");
    await as(A);
    await assert.rejects(c.query("DELETE FROM vnext_sent_lookups WHERE tenant_id = $1", [A.tenantId]), /permission denied/);
    await c.query("ROLLBACK");
  }
});
