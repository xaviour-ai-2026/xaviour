/**
 * Applies vnext/migrations/*.sql against the LOCAL development database only (Phase 3A).
 * Separate from apps/web/scripts/db-migrate-*.mjs on purpose: the production runner never sees this
 * directory, and this runner never sees production. It refuses any host other than localhost /
 * 127.0.0.1 and any database named like a deployed one. Idempotent: every file is IF NOT EXISTS.
 *
 * Usage:  node vnext/tools/db-migrate-vnext-local.mjs
 * Env:    XAVIOUR_LOCAL_DATABASE_URL (default postgres://localhost:5432/xaviour_local, the owner role)
 *         VNEXT_NODE_MODULES_FROM (where `pg` is installed; default: this checkout's apps/web, else ../xaviour-email/apps/web)
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// This checkout's own apps/web when installed, else a sibling checkout (same rule as tools/hooks.ts).
const ownApp = path.resolve(here, "..", "..", "apps", "web");
const modulesFrom = process.env.VNEXT_NODE_MODULES_FROM ?? (existsSync(path.join(ownApp, "node_modules", "pg")) ? ownApp : path.resolve(here, "..", "..", "..", "xaviour-email", "apps", "web"));
const pg = createRequire(path.join(modulesFrom, "package.json"))("pg");

const url = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const u = new URL(url);
const dbname = u.pathname.replace(/^\//, "");
if (!["localhost", "127.0.0.1", "::1", ""].includes(u.hostname)) {
  console.error(`REFUSED: host "${u.hostname}" is not local. vNext shadow migrations are local-only.`);
  process.exit(1);
}
if (/^xaviour_(dev|prod|rc)$/.test(dbname) || /prod/i.test(dbname)) {
  console.error(`REFUSED: "${dbname}" looks like a deployed or release database.`);
  process.exit(1);
}

const dir = path.join(here, "..", "migrations");
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  for (const f of files) {
    await client.query(readFileSync(path.join(dir, f), "utf8"));
    console.log(`applied ${f}`);
  }
  console.log(`done — ${files.length} vNext migration(s) against ${dbname}@${u.hostname || "localhost"}`);
} finally {
  await client.end();
}
