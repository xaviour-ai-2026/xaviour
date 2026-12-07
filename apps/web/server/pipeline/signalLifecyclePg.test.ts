import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import type { AuthenticatedUser } from "../identity";
import { injectPoolForTests } from "../db";
import { getStateStore } from "../state/stateStore";
import { signalLifeStore, verifySignals, resolveLiveSignal, activeSignals } from "./signalLifecycle";
import type { Signal } from "@xaviour/core/schemas";

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const APP_URL = process.env.XAVIOUR_LOCAL_APP_DATABASE_URL ?? "postgres://xaviour_app@localhost:5432/xaviour_local";
const TA = "t-siglife-a";
const TB = "t-siglife-b";
const userA: AuthenticatedUser = { tenantId: TA, userId: "u-siglife-a", sessionId: "s" };
const userB: AuthenticatedUser = { tenantId: TB, userId: "u-siglife-b", sessionId: "s" };
const app = new Pool({ connectionString: APP_URL, max: 3 });
const admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
let accA = "";
let accB = "";
let accA2 = "";

async function wipe(): Promise<void> {
  // thread_states is a table from an early design that no migration creates any more: it exists only on older
  // developer databases. Clean it where it exists, so this suite also runs on a freshly migrated database.
  for (const t of ["thread_states", "sync_state"]) {
    if ((await admin.query("SELECT to_regclass($1) AS t", [`public.${t}`])).rows[0].t === null) continue;
    await admin.query(`DELETE FROM ${t} WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  }
  await admin.query(`DELETE FROM google_accounts WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM users WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM tenants WHERE id IN ($1,$2)`, [TA, TB]);
}

before(async () => {
  await wipe();
  for (const [t, u] of [[TA, "u-siglife-a"], [TB, "u-siglife-b"]] as const) {
    await admin.query(`INSERT INTO tenants (id) VALUES ($1)`, [t]);
    await admin.query(`INSERT INTO users (tenant_id, id) VALUES ($1,$2)`, [t, u]);
  }
  const mk = async (t: string, u: string, sub: string) => {
    const r = await admin.query(
      `INSERT INTO google_accounts (tenant_id, user_id, google_sub, email, encrypted_refresh_token, wrapped_dek, key_version, granted_scopes, connected_at)
       VALUES ($1,$2,$3,$4,'ct','dek',1,'{}',now()) RETURNING id`, [t, u, sub, `${sub}@example.com`]);
    return r.rows[0].id as string;
  };
  accA = await mk(TA, "u-siglife-a", "sub-siglife-a");
  accB = await mk(TB, "u-siglife-b", "sub-siglife-b");
  accA2 = await mk(TA, "u-siglife-a", "sub-siglife-a2");
  injectPoolForTests(app);
});
after(async () => { await wipe(); await admin.end(); await app.end(); injectPoolForTests(null); });


const signals = [{ signalId: "s-test", expiry: { at: null, basis: "none" } }] as Signal[];
describe("signal lifecycle in real Postgres", () => {
  it("persists across handles, keeps resolution through concurrent sync, and isolates tenants", async () => {
    const a = signalLifeStore(userA, accA), b = signalLifeStore(userB, accB);
    await verifySignals(a, signals, Date.now());
    assert.deepEqual(await b.read(), {});
    await Promise.all([verifySignals(a, signals, Date.now()), resolveLiveSignal(signalLifeStore(userA, accA), "s-test")]);
    const restarted = signalLifeStore(userA, accA);
    assert.ok((await restarted.read())["s-test"]!.resolvedAt);
    await verifySignals(restarted, signals, Date.now());
    assert.equal(activeSignals(signals, await restarted.read()).length, 0);
    await verifySignals(b, signals, Date.now());
    assert.equal(activeSignals(signals, await b.read()).length, 1);
    assert.deepEqual(await signalLifeStore(userB, accA).read(), {});
    await assert.rejects(verifySignals(signalLifeStore(userB, accA), signals, Date.now()));
    const otherAccount = signalLifeStore(userA, accA2);
    await verifySignals(otherAccount, signals, Date.now());
    assert.equal(activeSignals(signals, await otherAccount.read()).length, 1, "same user's other account is independent");
    assert.equal(activeSignals(signals, await restarted.read()).length, 0);
    const raw = await admin.query("SELECT meta->'signalLifecycle' AS records FROM sync_state WHERE tenant_id=$1 AND google_account_id=$2", [TA, accA]);
    assert.deepEqual(Object.keys(raw.rows[0].records["s-test"]).sort(), ["expiresAt", "resolvedAt", "verifiedUntil"]);
  });
});
