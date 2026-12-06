/**
 * Opaque, revocable mobile sessions.
 *
 * The device holds `xms_` + 32 random bytes (base64url). The server stores
 * only the SHA-256 of that token, bound to tenant + user, with an absolute
 * expiry and a revocation timestamp. Resolving a bearer is a hash lookup —
 * nothing about the user is readable from the token itself, and a revoked or
 * expired row fails closed exactly like a missing one.
 *
 * Two stores: Postgres (RLS-bound, the runtime default) and memory (tests and
 * XAVIOUR_VAULT=memory runs), both dumb row stores — the rules live here.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AuthenticatedUser } from "./index";

export const MOBILE_TOKEN_PREFIX = "xms_";
/** A lost phone stops working after this without any server action. */
export const MOBILE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface MobileSessionRecord {
  id: string;
  tenantId: string;
  userId: string;
  tokenHash: string;
  client: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  /** XAV-101: what the token may do. null = a full session (the iOS sign-in); a list = a connected app's token. */
  scopes: string[] | null;
}

export interface MobileSessionStore {
  insert(rec: Omit<MobileSessionRecord, "id" | "createdAt">): Promise<MobileSessionRecord>;
  /** Lookup by hash BEFORE the tenant is known (RLS admits exactly that row). */
  findByTokenHash(tokenHash: string): Promise<MobileSessionRecord | null>;
  /** Tenant-scoped revocation; idempotent. */
  revoke(tenantId: string, id: string): Promise<void>;
  touch(tenantId: string, id: string): Promise<void>;
  /** XAV-101: one user's tokens for one client, newest first (tenant-scoped). */
  listForUser(tenantId: string, userId: string, client: string): Promise<MobileSessionRecord[]>;
  /** XAV-101: revoke only if the row belongs to this user. True when a live row was revoked. */
  revokeOwned(tenantId: string, userId: string, id: string): Promise<boolean>;
}

export const hashToken = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");

export function looksLikeMobileToken(token: string): boolean {
  return token.startsWith(MOBILE_TOKEN_PREFIX) && /^xms_[A-Za-z0-9_-]{43}$/.test(token);
}

export class MemoryMobileSessionStore implements MobileSessionStore {
  private rows = new Map<string, MobileSessionRecord>();

  async insert(rec: Omit<MobileSessionRecord, "id" | "createdAt">): Promise<MobileSessionRecord> {
    const row: MobileSessionRecord = { ...rec, id: randomUUID(), createdAt: new Date().toISOString() };
    this.rows.set(row.id, row);
    return { ...row };
  }

  async findByTokenHash(tokenHash: string): Promise<MobileSessionRecord | null> {
    for (const r of this.rows.values()) if (r.tokenHash === tokenHash) return { ...r };
    return null;
  }

  async revoke(tenantId: string, id: string): Promise<void> {
    const r = this.rows.get(id);
    if (r && r.tenantId === tenantId && !r.revokedAt) r.revokedAt = new Date().toISOString();
  }

  async touch(tenantId: string, id: string): Promise<void> {
    const r = this.rows.get(id);
    if (r && r.tenantId === tenantId) r.lastSeenAt = new Date().toISOString();
  }

  async listForUser(tenantId: string, userId: string, client: string): Promise<MobileSessionRecord[]> {
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId && r.userId === userId && r.client === client)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((r) => ({ ...r }));
  }

  async revokeOwned(tenantId: string, userId: string, id: string): Promise<boolean> {
    const r = this.rows.get(id);
    if (!r || r.tenantId !== tenantId || r.userId !== userId || r.revokedAt) return false;
    r.revokedAt = new Date().toISOString();
    return true;
  }

  /** Test helper: what is at rest (never a token, only its hash). */
  rawRows(): MobileSessionRecord[] {
    return [...this.rows.values()];
  }
}

export interface MintedMobileSession {
  /** The ONLY copy of the token: returned once, never stored, never logged. */
  token: string;
  sessionId: string;
  expiresAt: string;
}

export class MobileSessions {
  private readonly store: MobileSessionStore;
  private readonly now: () => number;

  constructor(store: MobileSessionStore, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  /** `scopes` null = a full session (iOS sign-in). A list = a connected app's token, limited by tokenScopes.ts. */
  async mint(user: Pick<AuthenticatedUser, "tenantId" | "userId">, client = "ios", scopes: string[] | null = null): Promise<MintedMobileSession> {
    const token = MOBILE_TOKEN_PREFIX + randomBytes(32).toString("base64url");
    const expiresAt = new Date(this.now() + MOBILE_SESSION_TTL_MS).toISOString();
    const row = await this.store.insert({
      tenantId: user.tenantId,
      userId: user.userId,
      tokenHash: hashToken(token),
      client,
      expiresAt,
      lastSeenAt: null,
      revokedAt: null,
      scopes,
    });
    return { token, sessionId: row.id, expiresAt };
  }

  /** The bearer → identity step. Null on unknown, revoked or expired. */
  async resolve(token: string): Promise<AuthenticatedUser | null> {
    if (!looksLikeMobileToken(token)) return null;
    const row = await this.store.findByTokenHash(hashToken(token));
    if (!row || row.revokedAt) return null;
    if (new Date(row.expiresAt).getTime() <= this.now()) return null;
    await this.store.touch(row.tenantId, row.id).catch(() => {});
    // A scoped token's user carries its scopes; resolveUser (index.ts) refuses routes they do not cover.
    return { sessionId: row.id, userId: row.userId, tenantId: row.tenantId, ...(row.scopes ? { scopes: row.scopes } : {}) };
  }

  /** XAV-101: a user's live (not revoked, not expired) tokens for one client. Never returns a token or its hash. */
  async listActive(user: Pick<AuthenticatedUser, "tenantId" | "userId">, client: string): Promise<Omit<MobileSessionRecord, "tokenHash">[]> {
    const rows = await this.store.listForUser(user.tenantId, user.userId, client);
    return rows.filter((r) => !r.revokedAt && new Date(r.expiresAt).getTime() > this.now()).map(({ tokenHash: _h, ...rest }) => rest);
  }

  /** XAV-101: revoke one of the user's own tokens by id (Settings). False when it is not theirs or already dead. */
  revokeById(user: Pick<AuthenticatedUser, "tenantId" | "userId">, id: string): Promise<boolean> {
    return this.store.revokeOwned(user.tenantId, user.userId, id);
  }

  /** Sign-out: the row is dead from this moment, whatever the device keeps. */
  async revoke(token: string): Promise<boolean> {
    if (!looksLikeMobileToken(token)) return false;
    const row = await this.store.findByTokenHash(hashToken(token));
    if (!row) return false;
    await this.store.revoke(row.tenantId, row.id);
    return true;
  }
}

// One instance across Next route module copies (same pattern as the vault).
const g = globalThis as { __xaviourMobileSessions?: MobileSessions | null };
let instance: MobileSessions | null = g.__xaviourMobileSessions ?? null;

export function injectMobileSessionsForTests(m: MobileSessions | null): void {
  instance = m;
  g.__xaviourMobileSessions = m;
}

export async function getMobileSessions(): Promise<MobileSessions> {
  if (!instance) instance = g.__xaviourMobileSessions ?? null;
  if (!instance) {
    if (process.env.XAVIOUR_VAULT === "memory") {
      instance = new MobileSessions(new MemoryMobileSessionStore());
    } else {
      const { PgMobileSessionStore } = await import("./mobileSessionsPg");
      instance = new MobileSessions(new PgMobileSessionStore());
    }
    g.__xaviourMobileSessions = instance;
  }
  return instance;
}
