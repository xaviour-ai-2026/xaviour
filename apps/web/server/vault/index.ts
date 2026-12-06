/**
 * Token vault — the ONLY module that touches refresh-token material.
 * Owns the lifecycle: connect / reconnect / duplicate detection / refresh
 * bookkeeping / reconnect-required / disconnect + Google revocation.
 * Refresh tokens are envelope-encrypted (TokenCipher) and bound to
 * {tenantId, userId, googleSub}; decrypting under any other owner fails.
 * Access tokens are NEVER stored here — they live only in the token broker's
 * per-account memory cache.
 */
import type { AuthenticatedUser } from "../identity";
import { getTokenCipher } from "../crypto";
import type { TokenCipher } from "../crypto/tokenCipher";
import {
  MemoryGoogleAccountStore,
  type GoogleAccountRecord,
  type GoogleAccountStore,
  type OAuthClientKind,
} from "./store";

/**
 * The DATA scopes Xaviour requests (Phase 2A decision, 2026-09-01): every
 * Gmail call is covered by gmail.modify; calendar.events covers the primary
 * calendar's events.list AND the confirmed events.insert that V1 needs.
 * calendar.events.freebusy and calendar.calendarlist.readonly were requested
 * but never called, so they are gone. The write scope already includes read
 * access, so calendar.events.readonly is deliberately NOT requested alongside.
 */
export const APPROVED_SCOPES = {
  gmail: "https://www.googleapis.com/auth/gmail.modify",
  calendarEvents: "https://www.googleapis.com/auth/calendar.events",
} as const;

/** Capabilities derived from what Google ACTUALLY granted — never assumed. */
export interface AccountCapabilities {
  gmail: boolean;
  calendarEvents: boolean;
}

export function capabilitiesOf(rec: Pick<GoogleAccountRecord, "grantedScopes">): AccountCapabilities {
  const has = (s: string) => rec.grantedScopes.includes(s);
  return {
    gmail: has(APPROVED_SCOPES.gmail),
    calendarEvents: has(APPROVED_SCOPES.calendarEvents),
  };
}

/** UI-facing connection state, derived purely from vault rows. */
export type GoogleConnectionState = "never" | "connected" | "reconnect_required";

export function connectionStateOf(accounts: Pick<GoogleAccountRecord, "revokedAt" | "reconnectRequiredAt" | "encryptedRefreshToken">[]): GoogleConnectionState {
  if (accounts.length === 0) return "never";
  const healthy = accounts.some((a) => !a.revokedAt && !a.reconnectRequiredAt && a.encryptedRefreshToken);
  return healthy ? "connected" : "reconnect_required";
}

/** The same Google account is already connected by a DIFFERENT app user. */
export class DuplicateAccountError extends Error {
  constructor() {
    super("This Google account is already connected to a different Xaviour user.");
    this.name = "DuplicateAccountError";
  }
}

/** Credentials are gone/invalid — user must run the consent flow again. */
export class ReconnectRequiredError extends Error {
  readonly accountId: string;
  constructor(accountId: string) {
    super("Google connection needs to be re-authorized.");
    this.name = "ReconnectRequiredError";
    this.accountId = accountId;
  }
}

export interface ConnectInput {
  googleSub: string;
  email: string;
  /** Absent when Google skipped re-issuing (should not happen with prompt=consent). */
  refreshToken: string | null;
  grantedScopes: string[];
  /** Which client issued `refreshToken`. Defaults to the web client. */
  oauthClient?: OAuthClientKind;
}

export type DisconnectResult =
  | { ok: true }
  | { ok: false; reason: "revocation_failed"; detail: string };

export class TokenVault {
  private readonly store: GoogleAccountStore;
  private readonly cipher: TokenCipher;
  /** Injectable for tests; only used for Google's revoke endpoint. */
  private readonly fetchImpl: typeof fetch;

  constructor(store: GoogleAccountStore, cipher: TokenCipher, fetchImpl: typeof fetch = fetch) {
    this.store = store;
    this.cipher = cipher;
    this.fetchImpl = fetchImpl;
  }

  /**
   * Bind a completed OAuth consent to the authenticated user.
   * New account → insert. Same user reconnecting → deterministic update.
   * Same Google account under a different user → refused (never overwrite).
   */
  async connect(user: AuthenticatedUser, input: ConnectInput): Promise<GoogleAccountRecord> {
    const existing = await this.store.findByTenantAndSub(user.tenantId, input.googleSub);
    if (existing && existing.userId !== user.userId) throw new DuplicateAccountError();

    const now = new Date().toISOString();
    const ctx = { tenantId: user.tenantId, userId: user.userId, googleSub: input.googleSub };
    const enc = input.refreshToken ? await this.cipher.encrypt(input.refreshToken, ctx) : null;

    if (!existing) {
      if (!enc) {
        throw new Error("Google did not return a refresh token — retry the consent flow.");
      }
      return this.store.insert({
        tenantId: user.tenantId,
        userId: user.userId,
        googleSub: input.googleSub,
        email: input.email,
        encryptedRefreshToken: enc.ciphertext,
        wrappedDek: enc.wrappedDek,
        keyVersion: enc.keyVersion,
        grantedScopes: input.grantedScopes,
        connectedAt: now,
        revokedAt: null,
        lastRefreshOkAt: null,
        reconnectRequiredAt: null,
        revokeFailedAt: null,
        oauthClient: input.oauthClient ?? "web",
      });
    }

    // Reconnect: refresh scopes/email, replace token material when Google
    // issued a new refresh token, clear every stale lifecycle flag.
    // A revoked/disconnected row holds no material, so a reconnect without a
    // fresh refresh token would "reconnect" into a dead credential — refuse.
    if (!enc && !existing.encryptedRefreshToken) {
      throw new Error("Google did not return a refresh token — retry the consent flow.");
    }
    return this.store.update(user.tenantId, existing.id, {
      email: input.email,
      grantedScopes: input.grantedScopes,
      connectedAt: now,
      revokedAt: null,
      reconnectRequiredAt: null,
      revokeFailedAt: null,
      // A NEW refresh token belongs to the client that just issued it.
      ...(enc
        ? {
            encryptedRefreshToken: enc.ciphertext,
            wrappedDek: enc.wrappedDek,
            keyVersion: enc.keyVersion,
            oauthClient: input.oauthClient ?? "web",
          }
        : {}),
    });
  }

  async listAccounts(user: AuthenticatedUser): Promise<GoogleAccountRecord[]> {
    return this.store.listByUser(user.tenantId, user.userId);
  }

  /** Ownership-checked fetch — the only way callers may address an account. */
  async requireOwnedAccount(user: AuthenticatedUser, accountId: string): Promise<GoogleAccountRecord> {
    const rec = await this.store.findById(user.tenantId, accountId);
    if (!rec || rec.userId !== user.userId) {
      throw new Error("Google account not found for this user.");
    }
    return rec;
  }

  /** Decrypt the refresh token for exactly this record's owner context. */
  async refreshTokenOf(rec: GoogleAccountRecord): Promise<string> {
    if (!rec.encryptedRefreshToken || !rec.wrappedDek || rec.revokedAt) {
      throw new ReconnectRequiredError(rec.id);
    }
    return this.cipher.decrypt(
      { ciphertext: rec.encryptedRefreshToken, wrappedDek: rec.wrappedDek, keyVersion: rec.keyVersion ?? 1 },
      { tenantId: rec.tenantId, userId: rec.userId, googleSub: rec.googleSub },
    );
  }

  async recordRefreshOk(tenantId: string, accountId: string): Promise<void> {
    await this.store.update(tenantId, accountId, { lastRefreshOkAt: new Date().toISOString() });
  }

  /** invalid_grant path: flag for reconnect; never crash-loop, never act. */
  async markReconnectRequired(tenantId: string, accountId: string): Promise<void> {
    await this.store.update(tenantId, accountId, { reconnectRequiredAt: new Date().toISOString() });
  }

  /**
   * Disconnect: revoke at Google FIRST; only on success destroy local token
   * material. A failed remote revocation is recorded (revokeFailedAt) and
   * reported — we never silently claim disconnection.
   */
  async disconnect(user: AuthenticatedUser, accountId: string): Promise<DisconnectResult> {
    const rec = await this.requireOwnedAccount(user, accountId);
    if (rec.revokedAt) return { ok: true }; // already disconnected — idempotent

    let refreshToken: string | null = null;
    try {
      refreshToken = await this.refreshTokenOf(rec);
    } catch {
      refreshToken = null; // nothing decryptable — treat as already-dead credentials
    }

    if (refreshToken) {
      try {
        const res = await this.fetchImpl("https://oauth2.googleapis.com/revoke", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: refreshToken }),
        });
        // Google returns 400 for already-invalid tokens — that outcome still
        // means the credential is dead, so proceed; 5xx/network means it may
        // still be live and we must NOT claim disconnection.
        if (!res.ok && res.status !== 400) {
          await this.store.update(rec.tenantId, rec.id, { revokeFailedAt: new Date().toISOString() });
          return { ok: false, reason: "revocation_failed", detail: `Google revoke returned ${res.status}` };
        }
      } catch (err) {
        await this.store.update(rec.tenantId, rec.id, { revokeFailedAt: new Date().toISOString() });
        return {
          ok: false,
          reason: "revocation_failed",
          detail: err instanceof Error ? err.name : "network error",
        };
      }
    }

    // Destroy local material; keep minimal audit metadata (ids, timestamps).
    await this.store.update(rec.tenantId, rec.id, {
      encryptedRefreshToken: null,
      wrappedDek: null,
      keyVersion: null,
      revokedAt: new Date().toISOString(),
      revokeFailedAt: null,
    });
    return { ok: true };
  }
}

// One vault instance across all Next route module copies (see accountContext).
const gv = globalThis as { __xaviourVault?: TokenVault | null };
let vault: TokenVault | null = gv.__xaviourVault ?? null;

/** Test seam: swap in a vault wired to a memory store / injected cipher. */
export function injectVaultForTests(v: TokenVault): void {
  vault = v;
  gv.__xaviourVault = v;
}

export async function getVault(): Promise<TokenVault> {
  if (!vault) vault = gv.__xaviourVault ?? null;
  if (!vault) {
    const cipher = await getTokenCipher();
    // Local Postgres is the default (encrypted persistence, survives restarts);
    // XAVIOUR_VAULT=memory is an explicit opt-out for throwaway runs.
    if (process.env.XAVIOUR_VAULT === "memory") {
      vault = new TokenVault(new MemoryGoogleAccountStore(), cipher);
    } else {
      const { PgGoogleAccountStore } = await import("./pgStore");
      vault = new TokenVault(new PgGoogleAccountStore(), cipher);
    }
    gv.__xaviourVault = vault;
  }
  return vault;
}
