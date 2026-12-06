/**
 * Local Postgres access for the shadow (Phase 3A). Connects as the runtime role (xaviour_app, no
 * BYPASSRLS) and runs every statement inside a tenant-scoped transaction, exactly like the
 * application's withTenantTransaction: BEGIN, SET LOCAL app.tenant_id / app.user_id, work, COMMIT.
 * Enrollment is read through the SECURITY DEFINER helper that returns routing ids only.
 * Refuses any non-local host: the shadow is local-only in Phase 3A.
 */
import pg from "pg";

const DEFAULT_URL = "postgres://xaviour_app@localhost:5432/xaviour_local";
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface Enrolled { tenantId: string; userId: string; googleAccountId: string; retentionDays: number }

export class ShadowDb {
  private readonly pool: pg.Pool;
  readonly url: string;
  constructor(url = process.env.XAVIOUR_LOCAL_APP_DATABASE_URL ?? DEFAULT_URL) {
    const u = new URL(url);
    if (!["localhost", "127.0.0.1", "::1", ""].includes(u.hostname)) throw new Error(`shadow db refused: host "${u.hostname}" is not local`);
    if (/prod|xaviour_dev|xaviour_rc/i.test(u.pathname)) throw new Error(`shadow db refused: "${u.pathname}" looks like a deployed database`);
    this.url = url;
    this.pool = new pg.Pool({ connectionString: url, max: 3 });
  }

  /** Routing ids of enrolled accounts. Empty means the shadow does nothing. */
  async enrolled(): Promise<Enrolled[]> {
    const r = await this.pool.query<{ tenant_id: string; user_id: string; google_account_id: string; retention_days: number }>("SELECT * FROM vnext_shadow_enrolled_accounts()");
    return r.rows.map((x: { tenant_id: string; user_id: string; google_account_id: string; retention_days: number }) => ({ tenantId: x.tenant_id, userId: x.user_id, googleAccountId: x.google_account_id, retentionDays: x.retention_days }));
  }

  /** BEGIN, tenant context, fn, COMMIT (ROLLBACK on throw). The context is transaction-local by construction. */
  async withTenant<T>(tenantId: string, userId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    if (!ID_RE.test(tenantId) || !ID_RE.test(userId)) throw new Error("invalid tenant/user id shape");
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)", [tenantId, userId]);
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
    finally { c.release(); }
  }

  async end(): Promise<void> { await this.pool.end(); }
}
