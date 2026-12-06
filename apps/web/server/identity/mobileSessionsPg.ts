/**
 * Postgres MobileSessionStore — runs as the RLS-bound `xaviour_app` role.
 * Writes and revocations happen inside the tenant context like every other
 * table. The one hash lookup sets `app.mobile_token_hash` transaction-locally
 * instead, which the policy admits for exactly that row; the setting vanishes
 * at COMMIT so a pooled connection never carries it into the next request.
 */
import { getAppPool, withTenantContext } from "../db";
import type { MobileSessionRecord, MobileSessionStore } from "./mobileSessions";

const COLS = "id, tenant_id, user_id, token_hash, client, created_at, expires_at, last_seen_at, revoked_at, scopes";

interface Row {
  id: string;
  tenant_id: string;
  user_id: string;
  token_hash: string;
  client: string;
  created_at: Date;
  expires_at: Date;
  last_seen_at: Date | null;
  revoked_at: Date | null;
  scopes: string[] | null;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function toRecord(r: Row): MobileSessionRecord {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    userId: r.user_id,
    tokenHash: r.token_hash,
    client: r.client,
    createdAt: r.created_at.toISOString(),
    expiresAt: r.expires_at.toISOString(),
    lastSeenAt: iso(r.last_seen_at),
    revokedAt: iso(r.revoked_at),
    scopes: r.scopes ?? null,
  };
}

export class PgMobileSessionStore implements MobileSessionStore {
  async insert(rec: Omit<MobileSessionRecord, "id" | "createdAt">): Promise<MobileSessionRecord> {
    const r = await withTenantContext(rec.tenantId, (c) =>
      c.query<Row>(
        `INSERT INTO mobile_sessions (tenant_id, user_id, token_hash, client, expires_at, last_seen_at, revoked_at, scopes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${COLS}`,
        [rec.tenantId, rec.userId, rec.tokenHash, rec.client, rec.expiresAt, rec.lastSeenAt, rec.revokedAt, rec.scopes],
      ),
    );
    return toRecord(r.rows[0]!);
  }

  async findByTokenHash(tokenHash: string): Promise<MobileSessionRecord | null> {
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return null;
    const client = await getAppPool().connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.mobile_token_hash', $1, true)", [tokenHash]);
      const r = await client.query<Row>(`SELECT ${COLS} FROM mobile_sessions WHERE token_hash = $1`, [tokenHash]);
      await client.query("COMMIT");
      return r.rows[0] ? toRecord(r.rows[0]) : null;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async revoke(tenantId: string, id: string): Promise<void> {
    await withTenantContext(tenantId, (c) =>
      c.query("UPDATE mobile_sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [id]),
    );
  }

  async touch(tenantId: string, id: string): Promise<void> {
    await withTenantContext(tenantId, (c) =>
      c.query("UPDATE mobile_sessions SET last_seen_at = now() WHERE id = $1", [id]),
    );
  }

  // XAV-101: a user's own tokens for one client. Runs in the tenant context; the user filter is in the query.
  async listForUser(tenantId: string, userId: string, client: string): Promise<MobileSessionRecord[]> {
    const r = await withTenantContext(tenantId, (c) =>
      c.query<Row>(`SELECT ${COLS} FROM mobile_sessions WHERE tenant_id = $1 AND user_id = $2 AND client = $3 ORDER BY created_at DESC LIMIT 50`, [tenantId, userId, client]),
    );
    return r.rows.map(toRecord);
  }

  async revokeOwned(tenantId: string, userId: string, id: string): Promise<boolean> {
    const r = await withTenantContext(tenantId, (c) =>
      c.query("UPDATE mobile_sessions SET revoked_at = now() WHERE id = $1 AND tenant_id = $2 AND user_id = $3 AND revoked_at IS NULL", [id, tenantId, userId]),
    );
    return (r.rowCount ?? 0) > 0;
  }
}
