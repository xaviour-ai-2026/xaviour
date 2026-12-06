/**
 * Tenant-scoped database boundary — the ONLY way product code touches
 * Postgres. Runtime connections use the `xaviour_app` role (no ownership,
 * NOBYPASSRLS), so FORCEd RLS policies always apply; the trusted tenant/user
 * context comes exclusively from the Phase 1 AuthenticatedUser and is set
 * with transaction-local set_config (third arg true = SET LOCAL semantics):
 * it vanishes at COMMIT/ROLLBACK, so a pooled connection can never leak one
 * request's tenant into the next.
 *
 * Never accept tenant/user ids from client payloads — callers pass the
 * server-side session identity, nothing else.
 */
import { Pool, type PoolClient } from "pg";
import { AwsSecretsManagerProvider } from "../secrets/AwsSecretsManagerProvider";
import type { AuthenticatedUser } from "../identity";

let pool: Pool | null = null;

/**
 * Production (XAVIOUR_DB_HOST set): connection composed from discrete env
 * vars — the password arrives via ECS secret injection from Secrets Manager,
 * never as part of a URL in the task definition — and TLS is REQUIRED with
 * certificate verification (the RDS CA bundle is baked into the image and
 * loaded via NODE_EXTRA_CA_CERTS). Development: the local URL, unchanged.
 */
function poolConfig(): ConstructorParameters<typeof Pool>[0] {
  const host = process.env.XAVIOUR_DB_HOST;
  if (host) {
    // The password is fetched per NEW connection from the runtime secret via
    // the TASK role (pg supports an async password callback) — never present
    // in the task definition, and rotation takes effect on the next connect.
    const runtimeSecretId = process.env.XAVIOUR_DB_RUNTIME_SECRET_ID;
    if (!runtimeSecretId) {
      throw new Error("XAVIOUR_DB_HOST is set but XAVIOUR_DB_RUNTIME_SECRET_ID is not — refusing a passwordless pool.");
    }
    const secrets = new AwsSecretsManagerProvider(runtimeSecretId);
    return {
      host,
      port: Number(process.env.XAVIOUR_DB_PORT ?? 5432),
      database: process.env.XAVIOUR_DB_NAME ?? "xaviour",
      user: process.env.XAVIOUR_DB_USER ?? "xaviour_app",
      password: async () => (await secrets.readJsonField(runtimeSecretId, "password")) ?? "",
      ssl: { rejectUnauthorized: true }, // rds.force_ssl=1 server-side; verified client-side
      max: 5,
      connectionTimeoutMillis: 4000,
    };
  }
  /** Runtime (RLS-bound) connection — xaviour_app, never the table owner. */
  const APP_URL =
    process.env.XAVIOUR_LOCAL_APP_DATABASE_URL ??
    "postgres://xaviour_app@localhost:5432/xaviour_local";
  return { connectionString: APP_URL, max: 5, connectionTimeoutMillis: 4000 };
}

export function getAppPool(): Pool {
  if (!pool) {
    pool = new Pool(poolConfig());
  }
  return pool;
}

/** Test seam: point the boundary at a differently-configured pool. */
export function injectPoolForTests(p: Pool | null): void {
  pool = p;
}

// Identity values participate in set_config; validate shape defensively even
// though they originate server-side (defense in depth, not authority).
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export class TenantContextError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "TenantContextError";
  }
}

export interface TenantTx {
  client: PoolClient;
  tenantId: string;
  userId: string;
}

/**
 * BEGIN → SET LOCAL app.tenant_id/app.user_id → fn → COMMIT (ROLLBACK on
 * throw). The context is transaction-local by construction; nothing persists
 * on the connection afterwards.
 */
export async function withTenantTransaction<T>(
  user: AuthenticatedUser,
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  if (!ID_RE.test(user.tenantId) || !ID_RE.test(user.userId)) {
    throw new TenantContextError("Invalid tenant/user id shape.");
  }
  const client = await getAppPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)", [
      user.tenantId,
      user.userId,
    ]);
    const result = await fn({ client, tenantId: user.tenantId, userId: user.userId });
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Tenant-only variant for infrastructure code that acts on a known tenant
 * without a full session (the token vault: broker refresh bookkeeping,
 * OAuth-callback writes). Same transaction-local discipline; RLS policies
 * key on tenant_id alone, so this grants nothing beyond that tenant.
 */
export async function withTenantContext<T>(
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!ID_RE.test(tenantId)) throw new TenantContextError("Invalid tenant id shape.");
  const client = await getAppPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Upsert the tenant + user identity rows for a session (dev provider mints
 * users on first sight; production IdP will do the same through this exact
 * path). Runs INSIDE the tenant context, so the RLS WITH CHECK itself proves
 * the row being created matches the caller's own tenant.
 */
export async function ensureIdentity(user: AuthenticatedUser): Promise<void> {
  await withTenantTransaction(user, async ({ client }) => {
    await client.query("INSERT INTO tenants (id) VALUES ($1) ON CONFLICT (id) DO NOTHING", [user.tenantId]);
    await client.query(
      "INSERT INTO users (tenant_id, id) VALUES ($1, $2) ON CONFLICT (tenant_id, id) DO NOTHING",
      [user.tenantId, user.userId],
    );
  });
}
