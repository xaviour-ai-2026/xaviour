/**
 * Operator view of in-app feedback — READ ONLY, run as the one-off migration
 * ECS task (same secrets as db-migrate-prod.mjs) with a command override:
 *
 *   node apps/web/scripts/feedback-list.mjs [--limit 50] [--with-message]
 *
 * Prints the newest feedback: created_at, type, section, status, locale,
 * platform. Messages are printed ONLY with --with-message (they end up in the
 * task's CloudWatch log). Never prints tenant/user ids, routes or build details
 * beyond the short SHA. Uses the owner-only read policy from migration 0015.
 */
import { createRequire } from "node:module";
import pg from "pg";
const require = createRequire(import.meta.url);
const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");

const args = process.argv.slice(2);
const withMessage = args.includes("--with-message");
const limitArg = Number(args[args.indexOf("--limit") + 1]);
const limit = args.includes("--limit") && Number.isInteger(limitArg) && limitArg > 0 && limitArg <= 500 ? limitArg : 50;

const secretId = process.env.XAVIOUR_DB_MASTER_SECRET_ID;
if (!secretId) { console.error("missing env XAVIOUR_DB_MASTER_SECRET_ID"); process.exit(2); }
const sm = new SecretsManagerClient({});
const m = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: secretId }))).SecretString ?? "{}");
const c = new pg.Client({ host: m.host, port: Number(m.port ?? 5432), database: process.env.XAVIOUR_DB_NAME ?? "xaviour", user: m.username, password: m.password, ssl: { rejectUnauthorized: true } });
await c.connect();
try {
  await c.query("BEGIN READ ONLY");
  const totals = await c.query(`SELECT status, type, count(*)::int n FROM user_feedback GROUP BY 1, 2 ORDER BY 1, 2`);
  console.log("FEEDBACK totals " + JSON.stringify(totals.rows));
  const rows = await c.query(
    `SELECT created_at, type, section, status, locale, client_platform, build_sha, context_included, message FROM user_feedback ORDER BY created_at DESC LIMIT $1`, [limit]);
  for (const r of rows.rows) {
    const { message, ...meta } = r;
    console.log("FEEDBACK " + JSON.stringify(withMessage ? { ...meta, message } : meta));
  }
  await c.query("ROLLBACK");
} finally {
  await c.end();
}
