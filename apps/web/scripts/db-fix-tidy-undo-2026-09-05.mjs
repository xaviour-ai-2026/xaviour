/**
 * ONE-OFF (2026-09-05, approved): the first Tidy V2 job's undo marked batches
 * Gmail refused as 'restored' (reason 'undo skipped: …'). Flip ONLY those rows
 * of ONLY that job back to 'moved' so "Undo again" can retry them.
 * Runs as the migration owner via the one-off ECS task. Read-only snapshot
 * first; single transaction; aborts unless exactly one undone job exists and
 * the affected count is the expected 226. Never touches any other table.
 */
import { createRequire } from "node:module";
import pg from "pg";
const require = createRequire(import.meta.url);
const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");
const EXPECTED = 226;
const need = (k) => { const v = process.env[k]; if (!v) { console.error(`missing env ${k}`); process.exit(2); } return v; };
const sm = new SecretsManagerClient({});
const master = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: need("XAVIOUR_DB_MASTER_SECRET_ID") }))).SecretString ?? "{}");
const c = new pg.Client({ host: master.host, port: Number(master.port ?? 5432), database: process.env.XAVIOUR_DB_NAME ?? "xaviour", user: master.username, password: master.password, ssl: { rejectUnauthorized: true } });
await c.connect();
try {
  const jobs = await c.query(`SELECT id, tenant_id, status, approved_count, moved, skipped, failed, restored FROM tidy_jobs WHERE status='undone'`);
  console.log("SNAPSHOT undone jobs:", jobs.rows.length, JSON.stringify(jobs.rows.map((r) => ({ id: r.id, ...r, tenant_id: undefined }))));
  if (jobs.rows.length !== 1) { console.error("ABORT: expected exactly one undone job"); process.exit(3); }
  const jobId = jobs.rows[0].id;
  const before = await c.query(`SELECT state, count(*)::int AS n FROM tidy_job_items WHERE job_id=$1 GROUP BY state ORDER BY state`, [jobId]);
  console.log("SNAPSHOT items by state (before):", JSON.stringify(before.rows));
  const affected = await c.query(`SELECT count(*)::int AS n FROM tidy_job_items WHERE job_id=$1 AND state='restored' AND reason LIKE 'undo skipped:%'`, [jobId]);
  console.log("AFFECTED rows (read-only count):", affected.rows[0].n);
  if (affected.rows[0].n !== EXPECTED) { console.error(`ABORT: affected ${affected.rows[0].n} != expected ${EXPECTED}`); process.exit(4); }
  await c.query("BEGIN");
  const u1 = await c.query(`UPDATE tidy_job_items SET state='moved', reason=NULL, updated_at=now() WHERE job_id=$1 AND state='restored' AND reason LIKE 'undo skipped:%'`, [jobId]);
  const u2 = await c.query(`UPDATE tidy_jobs j SET restored=(SELECT count(*) FROM tidy_job_items i WHERE i.job_id=j.id AND i.state='restored'), updated_at=now() WHERE j.id=$1 AND j.status='undone'`, [jobId]);
  if (u1.rowCount !== EXPECTED || u2.rowCount !== 1) { await c.query("ROLLBACK"); console.error(`ABORT (rolled back): items updated ${u1.rowCount}, jobs updated ${u2.rowCount}`); process.exit(5); }
  await c.query("COMMIT");
  console.log("UPDATED items:", u1.rowCount, "jobs:", u2.rowCount);
  const after = await c.query(`SELECT state, count(*)::int AS n FROM tidy_job_items WHERE job_id=$1 GROUP BY state ORDER BY state`, [jobId]);
  const job = await c.query(`SELECT status, approved_count, moved, skipped, failed, restored FROM tidy_jobs WHERE id=$1`, [jobId]);
  console.log("AFTER items by state:", JSON.stringify(after.rows), "job:", JSON.stringify(job.rows[0]));
} finally { await c.end(); }
