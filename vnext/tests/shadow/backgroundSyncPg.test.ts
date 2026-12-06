/**
 * td78 background sync over the REAL local database, as the runtime role xaviour_app under FORCE RLS, inside ONE
 * transaction that is always rolled back (nothing is applied). Proves the database half of "no duplicate concurrent syncs"
 * and "account isolation": the ingest lease admits one owner at a time; the background renewal (renewIfUnchanged) renews
 * only while the stored cursor is unchanged, the backfill is complete and no reconnect is pending, and clears a recorded
 * failure; another user of the same tenant can neither see nor renew the source; the routing function lists enrolled
 * accounts (ids only) for the scheduler. Skipped, loudly, when the local database is not reachable.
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
const SQL = readFileSync(path.join(here, "../../../apps/web/db/migrations/0017_vnext_state.sql"), "utf8");
const A: Session = { tenantId: "t-bgs-1", userId: "u-bgs-a" }, B: Session = { tenantId: "t-bgs-1", userId: "u-bgs-b" };
const T = (min: number) => new Date(Date.parse("2026-11-04T15:00:00.000Z") + min * 60_000).toISOString();

test("td78 Postgres: one lease owner at a time; guarded renewal; user isolation; routing ids for the scheduler (rolled back)", async (t) => {
  const u = new URL(URL_);
  if (!["localhost", "127.0.0.1", "::1"].includes(u.hostname) || u.pathname !== "/xaviour_local") throw new Error("local xaviour_local only");
  const c = new pg.Client({ connectionString: URL_ });
  try { await c.connect(); } catch { t.skip("local database not reachable"); return; }
  const as = async (s: Session | null) => {
    await c.query("RESET ROLE"); await c.query("SET LOCAL ROLE xaviour_app");
    await c.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)", [s?.tenantId ?? "", s?.userId ?? ""]);
  };
  try {
    await c.query("BEGIN");
    await c.query(SQL);
    await c.query("INSERT INTO tenants (id) VALUES ($1)", [A.tenantId]);
    for (const s of [A, B]) await c.query("INSERT INTO users (tenant_id, id) VALUES ($1, $2)", [s.tenantId, s.userId]);
    const accountOf = async (s: Session, email: string) => String((await c.query("INSERT INTO google_accounts (tenant_id, user_id, google_sub, email, encrypted_refresh_token, wrapped_dek, key_version, granted_scopes, connected_at) VALUES ($1,$2,$3,$4,'ct','dek',1,'{}',now()) RETURNING id", [s.tenantId, s.userId, `sub-${s.userId}`, email])).rows[0].id);
    const accA = await accountOf(A, "a@bgs.example"), accB = await accountOf(B, "b@bgs.example");
    for (const [s, acc] of [[A, accA], [B, accB]] as const) await c.query("INSERT INTO vnext_enrollment (tenant_id, user_id, google_account_id) VALUES ($1,$2,$3)", [s.tenantId, s.userId, acc]);

    // Routing: the scheduler's enumeration, as the runtime role with NO tenant context, sees ids of both enrolled accounts.
    await as(null);
    const routed = (await c.query("SELECT tenant_id, user_id, google_account_id::text AS acc FROM vnext_enrolled_accounts() WHERE tenant_id = $1 ORDER BY user_id", [A.tenantId])).rows;
    assert.deepEqual(routed.map((r) => [r.user_id, r.acc]), [[A.userId, accA], [B.userId, accB]]);
    assert.deepEqual(Object.keys(routed[0]!).sort(), ["acc", "tenant_id", "user_id"], "ids only");

    await as(A);
    const a = new PgStateStore(c, A);
    // The lease: a background owner and a Dock owner (another task) never hold the account at once.
    assert.equal(await a.claimIngest(accA, "bg-task", 600), true);
    assert.equal(await a.claimIngest(accA, "dock-task", 600), false, "a second run is refused while the first holds the lease");
    assert.equal(await a.claimIngest(accA, "bg-task", 600), true, "the holder's heartbeat renews it");
    await a.releaseIngest(accA, "bg-task", 60);
    assert.equal(await a.claimIngest(accA, "dock-task", 600), false, "a failed run's backoff holds the account");
    await c.query("UPDATE vnext_sources SET lease_until = now() - interval '1 second' WHERE tenant_id = $1 AND google_account_id = $2", [A.tenantId, accA]);
    assert.equal(await a.claimIngest(accA, "dock-task", 600), true, "once the backoff lapses, the next run takes it");
    await a.releaseIngest(accA, "dock-task", 0);

    // A caught-up source at history 5000 whose last read failed (transient), then the background check.
    await a.saveSource({ accountId: accA, source: "gmail", cursor: { historyId: "5000", backfillPageToken: null, backfillComplete: true, verifiedAt: T(-30), verifiedUntil: T(-10), lastError: "transient_failure", reauthRequired: false } });
    assert.equal(await a.renewIfUnchanged(accA, "4999", T(0), T(35)), false, "Gmail moved past the cursor: no renewal (the full run must read it)");
    assert.equal(await a.renewIfUnchanged(accA, "5000", T(0), T(35)), true);
    const s1 = (await a.sourceState(accA))!;
    assert.deepEqual([s1.verifiedAt, s1.verifiedUntil, s1.lastError, s1.historyId, s1.reauthRequired], [T(0), T(35), null, "5000", false], "renewed and the failure cleared");
    // Never while a backfill is paging or a reconnect is pending.
    await a.saveSource({ accountId: accA, source: "gmail", cursor: { historyId: "5000", backfillPageToken: "pg2", backfillComplete: false, verifiedAt: T(0), verifiedUntil: T(35), lastError: null, reauthRequired: false } });
    assert.equal(await a.renewIfUnchanged(accA, "5000", T(15), T(50)), false, "backfill still paging");
    await a.saveSource({ accountId: accA, source: "gmail", cursor: { historyId: "5000", backfillPageToken: null, backfillComplete: true, verifiedAt: T(0), verifiedUntil: T(0), lastError: "reauth_required", reauthRequired: true } });
    assert.equal(await a.renewIfUnchanged(accA, "5000", T(15), T(50)), false, "a reconnect is never papered over");
    await a.saveSource({ accountId: accA, source: "gmail", cursor: { historyId: "5000", backfillPageToken: null, backfillComplete: true, verifiedAt: T(0), verifiedUntil: T(35), lastError: null, reauthRequired: false } });

    // The cache fingerprint (data.ts keeps a warm Dock while it is unchanged): lease bookkeeping and a freshness renewal do
    // not change it; a moved cursor or a recorded failure does.
    const fp0 = await a.fingerprint();
    await a.claimIngest(accA, "bg-task", 600); await a.releaseIngest(accA, "bg-task", 0);
    assert.equal(await a.renewIfUnchanged(accA, "5000", T(15), T(50)), true);
    assert.equal(await a.fingerprint(), fp0, "claim, release and renewal keep the warm Dock");
    assert.equal((await a.loadSources())[0]!.cursor.verifiedAt, T(15), "the renewal is what a cached Dock re-reads (refreshFreshness)");
    await a.saveSource({ accountId: accA, source: "gmail", cursor: { historyId: "5001", backfillPageToken: null, backfillComplete: true, verifiedAt: T(16), verifiedUntil: T(51), lastError: null, reauthRequired: false } });
    const fp1 = await a.fingerprint();
    assert.notEqual(fp1, fp0, "a pull that moved the cursor rebuilds");
    await a.recordSourceFailure(accA, "ingest_failed");
    assert.notEqual(await a.fingerprint(), fp1, "a recorded failure rebuilds");
    await a.saveSource({ accountId: accA, source: "gmail", cursor: { historyId: "5000", backfillPageToken: null, backfillComplete: true, verifiedAt: T(0), verifiedUntil: T(35), lastError: null, reauthRequired: false } });

    // User b, same tenant: cannot see a's source, cannot renew it, cannot claim it.
    await as(B);
    const b = new PgStateStore(c, B);
    assert.equal(await b.sourceState(accA), null, "a's source is invisible to b");
    assert.equal(await b.renewIfUnchanged(accA, "5000", T(20), T(55)), false, "b cannot renew a's source");
    await c.query("SAVEPOINT s");
    await assert.rejects(b.claimIngest(accA, "b-task", 600), "b cannot create or claim a lease on a's account");
    await c.query("ROLLBACK TO SAVEPOINT s");
    await as(A);
    assert.equal((await a.sourceState(accA))!.verifiedAt, T(0), "a's freshness untouched by b");
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    await c.end();
  }
});
