/**
 * Token broker — per-account Google access tokens, MEMORY ONLY.
 * Replaces the old module-global single-user token. Every entry is keyed by
 * the vault account id, so concurrent users can never observe each other's
 * token. Refresh is mutex-coalesced per account; invalid_grant flags the
 * account reconnect-required (no crash-loop, no further API calls) and
 * surfaces ReconnectRequiredError to the caller.
 * Nothing in this file logs or persists token values.
 */
import { getSecretProvider } from "../secrets";
import { ReconnectRequiredError, type TokenVault } from "../vault";
import type { GoogleAccountRecord } from "../vault/store";
import { TOKEN_ENDPOINT } from "./oauthConfig";
import { iosOAuthClientId } from "./mobileOAuth";

const EXPIRY_MARGIN_S = 60; // refresh a minute early so in-flight calls never carry a dead token

interface CachedToken {
  token: string;
  expiresAt: number;
}

export class TokenBroker {
  private cache = new Map<string, CachedToken>();
  /** In-flight refresh per account — concurrent callers await the same one. */
  private inflight = new Map<string, Promise<string>>();

  private readonly vault: TokenVault;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(vault: TokenVault, fetchImpl: typeof fetch = fetch, now: () => number = Date.now) {
    this.vault = vault;
    this.fetchImpl = fetchImpl;
    this.now = now;
  }

  /** Seed the cache from a just-completed OAuth exchange (no extra refresh). */
  prime(accountId: string, accessToken: string, expiresInSeconds: number): void {
    this.cache.set(accountId, {
      token: accessToken,
      expiresAt: this.now() + Math.max(0, expiresInSeconds - EXPIRY_MARGIN_S) * 1000,
    });
  }

  /** Drop cached state for an account (disconnect / reconnect-required). */
  evict(accountId: string): void {
    this.cache.delete(accountId);
  }

  async accessTokenFor(account: GoogleAccountRecord): Promise<string> {
    if (account.reconnectRequiredAt || account.revokedAt) {
      throw new ReconnectRequiredError(account.id);
    }
    const cached = this.cache.get(account.id);
    if (cached && cached.expiresAt > this.now()) return cached.token;

    const running = this.inflight.get(account.id);
    if (running) return running;

    const p = this.refresh(account).finally(() => this.inflight.delete(account.id));
    this.inflight.set(account.id, p);
    return p;
  }

  private async refresh(account: GoogleAccountRecord): Promise<string> {
    const refreshToken = await this.vault.refreshTokenOf(account); // memory only
    // A refresh token only refreshes under the client that issued it: the
    // installed-app (iOS) client has no secret; the web client needs its own.
    const body = new URLSearchParams({ refresh_token: refreshToken, grant_type: "refresh_token" });
    if (account.oauthClient === "ios") {
      const clientId = iosOAuthClientId();
      if (!clientId) throw new Error("iOS OAuth client id is not configured on this backend.");
      body.set("client_id", clientId);
    } else {
      const secrets = getSecretProvider();
      const [clientId, clientSecret] = await Promise.all([
        secrets.get("google_oauth_client_id"),
        secrets.get("google_oauth_client_secret"),
      ]);
      if (!clientId || !clientSecret) throw new Error("Google OAuth client credentials missing.");
      body.set("client_id", clientId);
      body.set("client_secret", clientSecret);
    }

    const res = await this.fetchImpl(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });

    if (!res.ok) {
      // invalid_grant = revoked/expired credentials → controlled reconnect state.
      let code = "";
      try {
        code = ((await res.json()) as { error?: string }).error ?? "";
      } catch {
        /* non-JSON error body — treat by status alone */
      }
      if (res.status === 400 && code === "invalid_grant") {
        this.evict(account.id);
        await this.vault.markReconnectRequired(account.tenantId, account.id);
        throw new ReconnectRequiredError(account.id);
      }
      throw new Error(`Token refresh failed (${res.status}).`);
    }

    const data = (await res.json()) as { access_token: string; expires_in: number };
    this.cache.set(account.id, {
      token: data.access_token,
      expiresAt: this.now() + Math.max(0, (data.expires_in ?? 0) - EXPIRY_MARGIN_S) * 1000,
    });
    await this.vault.recordRefreshOk(account.tenantId, account.id);
    return data.access_token;
  }
}
