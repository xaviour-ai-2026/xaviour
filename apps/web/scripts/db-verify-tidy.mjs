/**
 * Tidy V2 post-migration verification — read-only, run as the one-off
 * migration ECS task (same secrets as db-migrate-prod.mjs). Prints:
 *   1. RLS enabled + forced on tidy_jobs / tidy_job_items
 *   2. tidy_resumable_jobs(): owner, SECURITY DEFINER, fixed search_path, ACL
 *   3. PUBLIC cannot execute it; xaviour_app can
 *   4. Cross-tenant: as xaviour_app under a foreign tenant context, 0 rows
 *      from both tables; without context, 0 rows; the helper still lists
 *      active jobs (routing ids only)
 * Nothing here logs a credential or any row content.
 */
import { createRequire } from "node:module";
import pg from "pg";
const require = createRequire(import.meta.url);
const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");
const need = (k) => { const v = process.env[k]; if (!v) { console.error(`missing env ${k}`); process.exit(2); } return v; };
const sm = new SecretsManagerClient({});
const readSecretJson = async (id) => JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: id }))).SecretString ?? "{}");
const master = await readSecretJson(need("XAVIOUR_DB_MASTER_SECRET_ID"));
const runtime = await readSecretJson(need("XAVIOUR_DB_RUNTIME_SECRET_ID"));
const database = process.env.XAVIOUR_DB_NAME ?? "xaviour";
const conn = (user, password) => new pg.Client({ host: master.host, port: Number(master.port ?? 5432), database, user, password, ssl: { rejectUnauthorized: true } });

const admin = conn(master.username, master.password);
await admin.connect();
const rls = await admin.query(`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('tidy_jobs','tidy_job_items') ORDER BY 1`);
console.log("RLS:", rls.rows.map((r) => `${r.relname} enabled=${r.relrowsecurity} forced=${r.relforcerowsecurity}`).join(" | "));
const fn = await admin.query(`SELECT r.rolname AS owner, p.prosecdef, p.proconfig, p.proacl::text FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner WHERE p.proname='tidy_resumable_jobs'`);
console.log("FUNCTION:", JSON.stringify(fn.rows[0]));
const priv = await admin.query(`SELECT has_function_privilege('xaviour_app','tidy_resumable_jobs()','EXECUTE') AS app_exec, has_function_privilege('public','tidy_resumable_jobs()','EXECUTE') AS public_exec`);
console.log("EXECUTE:", JSON.stringify(priv.rows[0]));
const roles = await admin.query(`SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname='xaviour_app'`);
console.log("ROLE xaviour_app:", JSON.stringify(roles.rows[0]));
const pol = await admin.query(`SELECT polname, polcmd, polroles::regrole[]::text AS roles FROM pg_policy WHERE polrelid='tidy_jobs'::regclass ORDER BY 1`);
console.log("POLICIES tidy_jobs:", JSON.stringify(pol.rows));
const totals = await admin.query(`SELECT (SELECT count(*) FROM tidy_jobs) AS jobs, (SELECT count(*) FROM tidy_job_items) AS items`);
console.log("TOTALS (owner view):", JSON.stringify(totals.rows[0]));
await admin.end();

const app = conn(runtime.username ?? "xaviour_app", runtime.password);
await app.connect();
try {
  await app.query("BEGIN");
  await app.query(`SELECT set_config('app.tenant_id', 'tenant-that-does-not-exist', true)`);
  const foreign = await app.query(`SELECT (SELECT count(*) FROM tidy_jobs) AS jobs, (SELECT count(*) FROM tidy_job_items) AS items`);
  console.log("CROSS-TENANT as xaviour_app (foreign tenant):", JSON.stringify(foreign.rows[0]));
  await app.query("ROLLBACK");
  const none = await app.query(`SELECT (SELECT count(*) FROM tidy_jobs) AS jobs, (SELECT count(*) FROM tidy_job_items) AS items`);
  console.log("NO CONTEXT as xaviour_app:", JSON.stringify(none.rows[0]));
  const helper = await app.query(`SELECT count(*) AS active FROM tidy_resumable_jobs()`);
  console.log("HELPER as xaviour_app (active jobs, ids only):", JSON.stringify(helper.rows[0]));
} finally { await app.end(); }
console.log("verify done");
