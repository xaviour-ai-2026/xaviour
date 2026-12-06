/**
 * Postgres implementation of GoogleAccountStore — LOCAL Postgres only,
 * running as the RLS-bound `xaviour_app` role through the shared tenant
 * boundary (server/db): every method executes inside a transaction with
 * app.tenant_id set, so FORCEd row-level security applies to the vault
 * exactly as it does to product state (Phase 2). Parameterized queries
 * throughout; no token plaintext ever reaches this file.
 */
import { withTenantContext } from "../db";
import type { GoogleAccountRecord, GoogleAccountStore } from "./store";

const COLS = `id, tenant_id, user_id, google_sub, email, encrypted_refresh_token,
  wrapped_dek, key_version, granted_scopes, connected_at, revoked_at,
  last_refresh_ok_at, reconnect_required_at, revoke_failed_at, oauth_client, created_at, updated_at`;

interface Row {
  id: string;
  tenant_id: string;
  user_id: string;
  google_sub: string;
  email: string;
  encrypted_refresh_token: string | null;
  wrapped_dek: string | null;
  key_version: number | null;
  granted_scopes: string[];
  connected_at: Date;
  revoked_at: Date | null;
  last_refresh_ok_at: Date | null;
  reconnect_required_at: Date | null;
  revoke_failed_at: Date | null;
  oauth_client: "web" | "ios";
  created_at: Date;
  updated_at: Date;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function toRecord(r: Row): GoogleAccountRecord {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    userId: r.user_id,
    googleSub: r.google_sub,
    email: r.email,
    encryptedRefreshToken: r.encrypted_refresh_token,
    wrappedDek: r.wrapped_dek,
    keyVersion: r.key_version,
    grantedScopes: r.granted_scopes ?? [],
    connectedAt: r.connected_at.toISOString(),
    revokedAt: iso(r.revoked_at),
    lastRefreshOkAt: iso(r.last_refresh_ok_at),
    reconnectRequiredAt: iso(r.reconnect_required_at),
    revokeFailedAt: iso(r.revoke_failed_at),
    oauthClient: r.oauth_client ?? "web",
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

/** camelCase patch key → column. Only vault-managed fields are updatable. */
const COL_FOR: Record<string, string> = {
  userId: "user_id",
  email: "email",
  encryptedRefreshToken: "encrypted_refresh_token",
  wrappedDek: "wrapped_dek",
  keyVersion: "key_version",
  grantedScopes: "granted_scopes",
  connectedAt: "connected_at",
  revokedAt: "revoked_at",
  lastRefreshOkAt: "last_refresh_ok_at",
  reconnectRequiredAt: "reconnect_required_at",
  revokeFailedAt: "revoke_failed_at",
  oauthClient: "oauth_client",
};

export class PgGoogleAccountStore implements GoogleAccountStore {
  async findByTenantAndSub(tenantId: string, googleSub: string): Promise<GoogleAccountRecord | null> {
    const r = await withTenantContext(tenantId, (c) =>
      c.query<Row>(`SELECT ${COLS} FROM google_accounts WHERE tenant_id = $1 AND google_sub = $2`, [tenantId, googleSub]),
    );
    return r.rows[0] ? toRecord(r.rows[0]) : null;
  }

  async findById(tenantId: string, id: string): Promise<GoogleAccountRecord | null> {
    const r = await withTenantContext(tenantId, (c) =>
      c.query<Row>(`SELECT ${COLS} FROM google_accounts WHERE id = $1`, [id]),
    );
    return r.rows[0] ? toRecord(r.rows[0]) : null;
  }

  async listByUser(tenantId: string, userId: string): Promise<GoogleAccountRecord[]> {
    const r = await withTenantContext(tenantId, (c) =>
      c.query<Row>(`SELECT ${COLS} FROM google_accounts WHERE tenant_id = $1 AND user_id = $2 ORDER BY created_at`, [tenantId, userId]),
    );
    return r.rows.map(toRecord);
  }

  async insert(rec: Omit<GoogleAccountRecord, "id" | "createdAt" | "updatedAt">): Promise<GoogleAccountRecord> {
    const r = await withTenantContext(rec.tenantId, (c) =>
      c.query<Row>(
      `INSERT INTO google_accounts (tenant_id, user_id, google_sub, email,
         encrypted_refresh_token, wrapped_dek, key_version, granted_scopes,
         connected_at, revoked_at, last_refresh_ok_at, reconnect_required_at, revoke_failed_at, oauth_client)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING ${COLS}`,
      [
        rec.tenantId, rec.userId, rec.googleSub, rec.email,
        rec.encryptedRefreshToken, rec.wrappedDek, rec.keyVersion, rec.grantedScopes,
        rec.connectedAt, rec.revokedAt, rec.lastRefreshOkAt, rec.reconnectRequiredAt, rec.revokeFailedAt,
        rec.oauthClient ?? "web",
      ]),
    );
    return toRecord(r.rows[0]!);
  }

  async update(tenantId: string, id: string, patch: Partial<GoogleAccountRecord>): Promise<GoogleAccountRecord> {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      const col = COL_FOR[k];
      if (!col) continue; // identity/timestamps are not patchable
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    }
    if (sets.length === 0) return (await this.findById(tenantId, id))!;
    vals.push(id);
    const r = await withTenantContext(tenantId, (c) =>
      c.query<Row>(
        `UPDATE google_accounts SET ${sets.join(", ")}, updated_at = now()
         WHERE id = $${vals.length} RETURNING ${COLS}`,
        vals,
      ),
    );
    if (!r.rows[0]) throw new Error("account not found");
    return toRecord(r.rows[0]);
  }
}
