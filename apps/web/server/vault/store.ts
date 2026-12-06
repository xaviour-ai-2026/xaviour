/**
 * GoogleAccountStore — persistence contract for the token vault, plus the
 * in-memory implementation used by tests and by localhost when no Postgres
 * is configured. The Postgres implementation lives in pgStore.ts; both are
 * dumb row stores — ALL business rules (duplicate detection, encryption,
 * lifecycle) live in vault/index.ts so they are identical across backends.
 */
import { randomUUID } from "node:crypto";

/** The two OAuth clients that can issue a refresh token Xaviour stores. */
export type OAuthClientKind = "web" | "ios";

/** One connected Google account. Refresh token only ever stored encrypted. */
export interface GoogleAccountRecord {
  id: string;
  tenantId: string;
  userId: string;
  /** Stable Google subject — THE identity key; email is display metadata. */
  googleSub: string;
  email: string;
  encryptedRefreshToken: string | null;
  wrappedDek: string | null;
  keyVersion: number | null;
  /** Scopes Google actually granted (space-joined, as returned). */
  grantedScopes: string[];
  connectedAt: string;
  revokedAt: string | null;
  lastRefreshOkAt: string | null;
  reconnectRequiredAt: string | null;
  /** Set when a Google-side revocation attempt failed (explicit, auditable). */
  revokeFailedAt: string | null;
  /**
   * Which OAuth client issued the stored refresh token. Refresh tokens are
   * bound to their client, so the broker refreshes an iOS-issued token with
   * the iOS client id and a web-issued one with the web client + secret.
   */
  oauthClient: OAuthClientKind;
  createdAt: string;
  updatedAt: string;
}

export interface GoogleAccountStore {
  /** Unique lookup by the identity key. */
  findByTenantAndSub(tenantId: string, googleSub: string): Promise<GoogleAccountRecord | null>;
  /** Tenant-scoped lookup — every access path carries its tenant (RLS-aligned). */
  findById(tenantId: string, id: string): Promise<GoogleAccountRecord | null>;
  listByUser(tenantId: string, userId: string): Promise<GoogleAccountRecord[]>;
  insert(rec: Omit<GoogleAccountRecord, "id" | "createdAt" | "updatedAt">): Promise<GoogleAccountRecord>;
  /** Partial update; store stamps updatedAt. Tenant-scoped like findById. */
  update(tenantId: string, id: string, patch: Partial<GoogleAccountRecord>): Promise<GoogleAccountRecord>;
}

export class MemoryGoogleAccountStore implements GoogleAccountStore {
  private rows = new Map<string, GoogleAccountRecord>();

  async findByTenantAndSub(tenantId: string, googleSub: string): Promise<GoogleAccountRecord | null> {
    for (const r of this.rows.values()) {
      if (r.tenantId === tenantId && r.googleSub === googleSub) return { ...r };
    }
    return null;
  }

  async findById(tenantId: string, id: string): Promise<GoogleAccountRecord | null> {
    const r = this.rows.get(id);
    return r && r.tenantId === tenantId ? { ...r } : null;
  }

  async listByUser(tenantId: string, userId: string): Promise<GoogleAccountRecord[]> {
    return [...this.rows.values()]
      .filter((r) => r.tenantId === tenantId && r.userId === userId)
      .map((r) => ({ ...r }));
  }

  async insert(rec: Omit<GoogleAccountRecord, "id" | "createdAt" | "updatedAt">): Promise<GoogleAccountRecord> {
    if (await this.findByTenantAndSub(rec.tenantId, rec.googleSub)) {
      throw new Error("duplicate (tenant_id, google_sub)"); // mirrors the PG unique index
    }
    const now = new Date().toISOString();
    const row: GoogleAccountRecord = { ...rec, id: randomUUID(), createdAt: now, updatedAt: now };
    this.rows.set(row.id, row);
    return { ...row };
  }

  async update(tenantId: string, id: string, patch: Partial<GoogleAccountRecord>): Promise<GoogleAccountRecord> {
    const cur = this.rows.get(id);
    if (!cur || cur.tenantId !== tenantId) throw new Error("account not found");
    const next = { ...cur, ...patch, id, updatedAt: new Date().toISOString() };
    this.rows.set(id, next);
    return { ...next };
  }

  /** Test helper: raw row access to prove what is (and is not) at rest. */
  rawRows(): GoogleAccountRecord[] {
    return [...this.rows.values()];
  }
}
