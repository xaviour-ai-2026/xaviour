/**
 * Local-dev migration runner for the Phase 1 vault schema.
 * Applies db/migrations/*.sql in filename order against the LOCAL database
 * only — it hard-refuses any database named like the deployed landing DBs
 * (xaviour_dev / xaviour_prod) so this can never touch AWS data even with a
 * mispasted connection string. Idempotent: every migration is IF NOT EXISTS.
 *
 * Usage:  node scripts/db-migrate-local.mjs
 * Env:    XAVIOUR_LOCAL_DATABASE_URL (default postgres://localhost:5432/xaviour_local)
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const url = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const dbname = new URL(url).pathname.replace(/^\//, "");
if (/^xaviour_(dev|prod)$/.test(dbname)) {
  console.error(`REFUSED: "${dbname}" is a deployed landing-page database. Local vault only.`);
  process.exit(1);
}

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  for (const f of files) {
    await client.query(readFileSync(path.join(dir, f), "utf8"));
    console.log(`applied ${f}`);
  }
  console.log(`done — ${files.length} migration(s) against ${dbname}`);
} finally {
  await client.end();
}
