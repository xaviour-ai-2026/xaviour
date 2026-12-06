/**
 * Erase one Xaviour user's product data on request (privacy notice: "Email privacy@xaviour.ai to have your product
 * data erased", within one month). Runbook: docs/ops/erase-user.md.
 *
 *   node apps/web/scripts/erase-user.mjs --email person@example.com            # dry run: counts only, nothing changes
 *   node apps/web/scripts/erase-user.mjs --email person@example.com --apply    # deletes, in one transaction
 *   (--tenant t-g-… instead of --email when the tenant id is known)
 *
 * Production: run as the one-off migration ECS task (owner role, XAVIOUR_DB_MASTER_SECRET_ID), like feedback-list.mjs.
 * Local: XAVIOUR_LOCAL_DATABASE_URL (default postgres://localhost:5432/xaviour_local).
 * Every user has their own tenant, so erasing = deleting every row of that tenant in every table that has a tenant_id,
 * children before parents, then the tenant itself. RLS stays on: the transaction carries the same app.tenant_id /
 * app.user_id the app sets, so the delete can never reach another tenant. The admission and beta rows go too, which
 * frees the user's place. Prints table names and counts only — never an address, subject or token.
 */
import { createRequire } from "node:module";
import pg from "pg";
const require = createRequire(import.meta.url);

const args = process.argv.slice(2);
const arg = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const email = arg("--email")?.trim().toLowerCase();
const tenantArg = arg("--tenant")?.trim();
const apply = args.includes("--apply");
if (!email === !tenantArg) { console.error("usage: erase-user.mjs (--email <address> | --tenant <id>) [--apply]"); process.exit(2); }
if (tenantArg && !/^[A-Za-z0-9_-]{1,64}$/.test(tenantArg)) { console.error("malformed --tenant"); process.exit(2); }

/** Owner connection: the master secret in production, the local database otherwise. */
async function connect() {
  const secretId = process.env.XAVIOUR_DB_MASTER_SECRET_ID;
  if (!secretId) return new pg.Client({ connectionString: process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local" });
  const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");
  const m = JSON.parse((await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: secretId }))).SecretString ?? "{}");
  return new pg.Client({ host: m.host, port: Number(m.port ?? 5432), database: process.env.XAVIOUR_DB_NAME ?? "xaviour", user: m.username, password: m.password, ssl: { rejectUnauthorized: true } });
}

const scope = (c, tenant, user) => c.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)", [tenant, user ?? ""]);

/** Public tables with a tenant_id, ordered so every table comes before the tables it references (children first). */
async function tenantTablesChildrenFirst(c) {
  const tables = (await c.query(`SELECT table_name FROM information_schema.columns WHERE table_schema='public' AND column_name='tenant_id' ORDER BY 1`)).rows.map((r) => r.table_name);
  const refs = (await c.query(`SELECT cl.relname AS child, pr.relname AS parent FROM pg_constraint k
      JOIN pg_class cl ON cl.oid=k.conrelid JOIN pg_class pr ON pr.oid=k.confrelid JOIN pg_namespace n ON n.oid=cl.relnamespace
      WHERE k.contype='f' AND n.nspname='public' AND cl.relname <> pr.relname`)).rows;
  const order = [], done = new Set(), visiting = new Set();
  const visit = (t) => {   // depth-first: everything that references t is placed before t
    if (done.has(t) || visiting.has(t)) return;
    visiting.add(t);
    for (const r of refs) if (r.parent === t && tables.includes(r.child)) visit(r.child);
    visiting.delete(t); done.add(t); order.push(t);
  };
  for (const t of tables) visit(t);
  return order;
}

const c = await connect();
await c.connect();
let committed = false;
try {
  await c.query("BEGIN");
  // Which tenant: given, or the one whose connected Google account carries the address (one tenant at a time; every query also names the tenant, so an owner that bypasses RLS gets the same answer).
  let tenant = tenantArg;
  if (!tenant) {
    const all = (await c.query("SELECT id FROM tenants ORDER BY id")).rows.map((r) => r.id);
    const hits = [];
    for (const t of all) {
      await scope(c, t);
      if ((await c.query("SELECT 1 FROM google_accounts WHERE tenant_id=$1 AND lower(email)=$2 LIMIT 1", [t, email])).rowCount) hits.push(t);
    }
    if (hits.length !== 1) { console.error(`ERASE refused: ${hits.length} tenants have a Google account with that address (need exactly 1). Use --tenant.`); process.exit(3); }
    tenant = hits[0];
  }
  await scope(c, tenant);
  const users = (await c.query("SELECT id FROM users WHERE tenant_id=$1", [tenant])).rows.map((r) => r.id);
  if (users.length > 1) { console.error(`ERASE refused: tenant has ${users.length} users; this script erases single-user tenants only.`); process.exit(3); }
  if (!users.length && !(await c.query("SELECT 1 FROM tenants WHERE id=$1", [tenant])).rowCount) { console.error("ERASE refused: no such tenant."); process.exit(3); }
  await scope(c, tenant, users[0]);

  // A refresh token still stored means Xaviour was never disconnected: the grant stays listed at Google until the user
  // revokes it there (myaccount.google.com/permissions). Deleting the row destroys Xaviour's copy either way.
  const live = (await c.query("SELECT count(*)::int n FROM google_accounts WHERE tenant_id=$1 AND encrypted_refresh_token IS NOT NULL AND revoked_at IS NULL", [tenant])).rows[0].n;
  if (live) console.log(`ERASE note: ${live} Google account(s) not disconnected — ask the user to revoke Xaviour at myaccount.google.com/permissions too.`);

  const counts = {};
  for (const t of await tenantTablesChildrenFirst(c)) {
    const n = apply
      ? (await c.query(`DELETE FROM ${pg.escapeIdentifier(t)} WHERE tenant_id=$1`, [tenant])).rowCount
      : (await c.query(`SELECT count(*)::int n FROM ${pg.escapeIdentifier(t)} WHERE tenant_id=$1`, [tenant])).rows[0].n;
    if (n) counts[t] = n;
  }
  counts.tenants = apply ? (await c.query("DELETE FROM tenants WHERE id=$1", [tenant])).rowCount : 1;
  console.log(`ERASE ${apply ? "deleted" : "would delete (dry run)"} ${JSON.stringify(counts)}`);
  if (apply) {
    // Proof before commit: nothing of this tenant is left in any table.
    for (const t of await tenantTablesChildrenFirst(c)) {
      const left = (await c.query(`SELECT count(*)::int n FROM ${pg.escapeIdentifier(t)} WHERE tenant_id=$1`, [tenant])).rows[0].n;
      if (left) throw new Error(`rows left in ${t}: ${left}`);
    }
    await c.query("COMMIT"); committed = true;
    console.log("ERASE committed");
  }
} finally {
  if (!committed) await c.query("ROLLBACK").catch(() => {});
  await c.end();
}
