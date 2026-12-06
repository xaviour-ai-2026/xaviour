/**
 * Google OAuth 2.0 Authorization Code flow — production-grade, multi-user.
 *
 * Protections implemented here (each has a dedicated test):
 *  - `state`: HMAC-signed {sha256(verifier), sessionId, exp}, session-bound,
 *    10-min TTL, tied to the signed HttpOnly txn cookie; missing/altered/
 *    expired/foreign-session states are rejected BEFORE any token exchange.
 *  - PKCE S256: fresh code_verifier per transaction, challenge sent on the
 *    authorization request, verifier sent on exchange.
 *  - Identity binding: the connected account is keyed by the stable Google
 *    `sub` from the ID token (email is display metadata only) and bound to
 *    the authenticated app user via the token vault.
 *  - Granted scopes are taken from Google's response, never assumed.
 * Refresh tokens go straight into the vault (encrypted); access tokens are
 * handed to the broker's memory cache and never persisted or logged.
 */
import { createHash, randomBytes } from "node:crypto";
import { deriveSigningKey, signPayload, verifyPayload } from "../crypto";
import type { AuthenticatedUser } from "../identity";
import { DuplicateAccountError, type TokenVault } from "../vault";
import type { GoogleAccountRecord } from "../vault/store";
import { getSecretProvider } from "../secrets";
import { AUTH_ENDPOINT, SCOPES, TOKEN_ENDPOINT, oauthConfig } from "./oauthConfig";
import { TXN_TTL_MS } from "./txnStore";

interface StatePayload {
  txn: string; // sha256(code_verifier) — binds the state to the txn cookie
  sid: string;
  exp: number;
}

/**
 * The PKCE transaction travels in a signed HttpOnly cookie, not server memory:
 * with 1–N ECS tasks and rolling deploys, /start and /callback are not
 * guaranteed to reach the same process, and a memory store loses the verifier
 * mid-consent (the production "bounce back to Connect" bug). Stateless cookie
 * + signed state keep every guarantee except strict server-side single-use,
 * which Google's single-use authorization code still enforces.
 */
export interface ConnectTxnCookie {
  sid: string; // the app session this transaction belongs to
  v: string;   // PKCE code_verifier
  exp: number;
}
export const CONNECT_TXN_COOKIE = "xav_connect";

export type CallbackFailure =
  | "missing_state"
  | "invalid_state"
  | "expired_state"
  | "replayed_state"
  | "session_mismatch"
  | "missing_code"
  | "google_error"
  | "exchange_failed"
  | "identity_missing"
  | "duplicate_account"
  | "no_refresh_token";

export type CallbackResult =
  | { ok: true; account: GoogleAccountRecord; accessToken: string; expiresInSeconds: number }
  | { ok: false; failure: CallbackFailure; detail?: string };

export interface OAuthFlowDeps {
  vault: TokenVault;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const b64urlSha256 = (s: string) => createHash("sha256").update(s).digest("base64url");

/** Decode a JWT payload WITHOUT signature verification — acceptable only for
 * the ID token received directly from Google's token endpoint over TLS in the
 * same exchange (audience/issuer still checked). Documented in the Phase 1
 * evidence file; full JWKS verification arrives with the prod deployment. */
function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export class OAuthFlow {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  private readonly deps: OAuthFlowDeps;

  constructor(deps: OAuthFlowDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? Date.now;
  }

  private async clientCredentials(): Promise<{ id: string; secret: string }> {
    const secrets = getSecretProvider();
    const [id, secret] = await Promise.all([
      secrets.get("google_oauth_client_id"),
      secrets.get("google_oauth_client_secret"),
    ]);
    if (!id || !secret) {
      throw new Error("Google OAuth client credentials missing from the secret store.");
    }
    return { id, secret };
  }

  /**
   * Start an authorization transaction bound to this session. Returns the
   * Google URL plus the signed txn cookie VALUE the route must set.
   */
  async beginAuth(user: AuthenticatedUser): Promise<{ url: string; txnCookie: string }> {
    const { id: clientId } = await this.clientCredentials();
    const codeVerifier = randomBytes(48).toString("base64url"); // 64 chars, in [43,128]
    const exp = this.now() + TXN_TTL_MS;
    const txnCookie = signPayload(
      { sid: user.sessionId, v: codeVerifier, exp } satisfies ConnectTxnCookie,
      await deriveSigningKey("connect-txn"),
    );
    const stateKey = await deriveSigningKey("oauth-state");
    const state = signPayload(
      { txn: b64urlSha256(codeVerifier), sid: user.sessionId, exp } satisfies StatePayload,
      stateKey,
    );
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: oauthConfig().redirectUri,
      response_type: "code",
      scope: SCOPES.join(" "),
      access_type: "offline",
      prompt: "consent", // forces refresh-token issuance on every (re)connect
      state,
      code_challenge: b64urlSha256(codeVerifier),
      code_challenge_method: "S256",
      include_granted_scopes: "false", // never silently widen via incremental auth
    });
    return { url: `${AUTH_ENDPOINT}?${params}`, txnCookie };
  }

  /** Validate state/session/PKCE, exchange the code, bind identity, store tokens. */
  async handleCallback(
    user: AuthenticatedUser,
    params: URLSearchParams,
    txnCookieValue: string | null,
  ): Promise<CallbackResult> {
    if (params.get("error")) return { ok: false, failure: "google_error", detail: params.get("error")! };

    const state = params.get("state");
    if (!state) return { ok: false, failure: "missing_state" };
    const stateKey = await deriveSigningKey("oauth-state");
    const payload = verifyPayload<StatePayload>(state, stateKey);
    if (!payload?.txn || !payload.sid) return { ok: false, failure: "invalid_state" };
    if (payload.exp < this.now()) return { ok: false, failure: "expired_state" };

    const txn = txnCookieValue
      ? verifyPayload<ConnectTxnCookie>(txnCookieValue, await deriveSigningKey("connect-txn"))
      : null;
    // A browser without a live txn cookie never started this flow here (or the
    // cookie already served a callback and was cleared) — treated as a replay.
    if (!txn?.sid || !txn.v || typeof txn.exp !== "number" || txn.exp < this.now()) {
      return { ok: false, failure: "replayed_state" };
    }
    // State, cookie and caller must all describe the SAME session, and the
    // state must be the one minted for THIS verifier — a stolen redirect
    // cannot be completed in another browser or under another session.
    if (payload.sid !== user.sessionId || txn.sid !== user.sessionId) {
      return { ok: false, failure: "session_mismatch" };
    }
    if (payload.txn !== b64urlSha256(txn.v)) return { ok: false, failure: "invalid_state" };

    const code = params.get("code");
    if (!code) return { ok: false, failure: "missing_code" };

    const { id: clientId, secret: clientSecret } = await this.clientCredentials();
    const res = await this.fetchImpl(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: oauthConfig().redirectUri,
        grant_type: "authorization_code",
        code_verifier: txn.v,
      }),
    });
    if (!res.ok) return { ok: false, failure: "exchange_failed", detail: `HTTP ${res.status}` };

    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
      refresh_token?: string;
      scope?: string;
      id_token?: string;
    };
    if (!data.access_token || !data.id_token) {
      const missing = [!data.access_token && "access_token", !data.id_token && "id_token"]
        .filter(Boolean)
        .join("+");
      return { ok: false, failure: "exchange_failed", detail: `token response missing ${missing}` };
    }

    const claims = decodeJwtPayload(data.id_token);
    const sub = typeof claims?.sub === "string" ? claims.sub : null;
    const email = typeof claims?.email === "string" ? claims.email : "";
    const iss = claims?.iss;
    const aud = claims?.aud;
    if (!sub || (iss !== "https://accounts.google.com" && iss !== "accounts.google.com") || aud !== clientId) {
      return { ok: false, failure: "identity_missing" };
    }

    const grantedScopes = (data.scope ?? "").split(" ").filter(Boolean);
    try {
      const account = await this.deps.vault.connect(user, {
        googleSub: sub,
        email,
        refreshToken: data.refresh_token ?? null,
        grantedScopes,
      });
      return {
        ok: true,
        account,
        accessToken: data.access_token,
        expiresInSeconds: data.expires_in ?? 0,
      };
    } catch (err) {
      if (err instanceof DuplicateAccountError) return { ok: false, failure: "duplicate_account" };
      if (err instanceof Error && /refresh token/.test(err.message)) {
        return { ok: false, failure: "no_refresh_token" };
      }
      throw err;
    }
  }
}
