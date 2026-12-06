/**
 * Production migration runner — executed ONLY as a one-off ECS task under the
 * MIGRATION task role. It fetches both credentials itself from Secrets
 * Manager (task-role identity; the app role cannot read the master secret and
 * no credential ever appears in a task definition or RunTask call):
 *
 *   XAVIOUR_DB_MASTER_SECRET_ID   RDS-generated JSON {username,password,host,port,...}
 *   XAVIOUR_DB_RUNTIME_SECRET_ID  JSON {username,password} — the NOBYPASSRLS app login,
 *                                 seeded out of band BEFORE the first migration
 *   XAVIOUR_DB_NAME               database name (default "xaviour")
 *
 * Applies db/migrations/*.sql in filename order (idempotent — IF NOT EXISTS
 * throughout), rewriting the one local-only literal (GRANT CONNECT ON
 * DATABASE xaviour_local) to the real database name, then aligns the runtime
 * role's password with the runtime secret so the app can log in. TLS is
 * required and verified (RDS CA bundle via NODE_EXTRA_CA_CERTS).
 * Nothing here logs a credential.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

// NODE_PATH covers CJS require; ESM import does not honor it, so bridge.
const require = createRequire(import.meta.url);
const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");

const need = (k) => {
  const v = process.env[k];
  if (!v) {
    console.error(`missing required env ${k}`);
    process.exit(2);
  }
  return v;
};

const sm = new SecretsManagerClient({});
const readSecretJson = async (id) => {
  const out = await sm.send(new GetSecretValueCommand({ SecretId: id }));
  return JSON.parse(out.SecretString ?? "{}");
};

const master = await readSecretJson(need("XAVIOUR_DB_MASTER_SECRET_ID"));
const runtime = await readSecretJson(need("XAVIOUR_DB_RUNTIME_SECRET_ID"));
if (!master.host || !master.username || !master.password) {
  console.error("master secret is missing host/username/password fields");
  process.exit(2);
}
if (!runtime.password) {
  console.error("runtime secret has no password — seed xaviour/<env>/db/runtime out of band first");
  process.exit(2);
}

const database = process.env.XAVIOUR_DB_NAME ?? "xaviour";
const client = new pg.Client({
  host: master.host,
  port: Number(master.port ?? 5432),
  database,
  user: master.username,
  password: master.password,
  ssl: { rejectUnauthorized: true },
});

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();

await client.connect();
try {
  for (const f of files) {
    const sql = readFileSync(path.join(dir, f), "utf8")
      // The only environment-specific literal in the migration set.
      .replaceAll("DATABASE xaviour_local", `DATABASE ${database}`)
      // RDS: only a true superuser may SPECIFY the SUPERUSER/BYPASSRLS
      // attributes in ALTER ROLE, even to their default values, and the RDS
      // master is not one. Both are already the defaults on a fresh role; the
      // guarantee is VERIFIED below instead of set here.
      .replaceAll(
        "ALTER ROLE xaviour_app NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE",
        "ALTER ROLE xaviour_app NOCREATEDB NOCREATEROLE",
      );
    await client.query(sql);
    console.log(`applied ${f}`);
  }
  // Role DDL cannot take bind parameters; quote defensively (value is ours,
  // from Secrets Manager, but defense in depth costs one line).
  const quoted = String(runtime.password).replaceAll("'", "''");
  await client.query(`ALTER ROLE xaviour_app LOGIN PASSWORD '${quoted}' NOCREATEDB NOCREATEROLE`);
  // The NOBYPASSRLS guarantee, VERIFIED (RDS forbids setting it explicitly):
  // a runtime role that could bypass RLS voids the whole tenant-isolation design.
  const { rows } = await client.query(
    "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'xaviour_app'",
  );
  if (!rows[0] || rows[0].rolsuper || rows[0].rolbypassrls) {
    console.error("FATAL: xaviour_app is superuser or BYPASSRLS — refusing to leave this state in place");
    process.exit(3);
  }
  console.log(`done — ${files.length} migration(s) against ${database}; runtime role verified NOBYPASSRLS, password aligned`);
} finally {
  await client.end();
}
