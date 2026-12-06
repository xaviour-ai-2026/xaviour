/**
 * Native iOS Google authorization — the server half.
 *
 * The phone runs Authorization Code + PKCE against the dedicated iOS OAuth
 * client (an installed-app client: public client id, NO secret) and hands the
 * resulting authorization code, its PKCE verifier and the nonce to this
 * module. Everything consequential happens here: the code is exchanged with
 * Google, the ID token is validated against the EXPECTED iOS client, and the
 * refresh token goes straight into the encrypted vault tagged `ios` so the
 * broker refreshes it under the client that issued it. No Google token is
 * ever returned to the device.
 *
 * Enablement is one explicit switch: XAVIOUR_IOS_OAUTH_CLIENT_ID. Unset (as
 * production is today) means every mobile-auth surface is absent — the
 * exchange route 404s and the opaque bearer transport is never consulted —
 * so a Debug build can never reach production's OAuth configuration.
 */
import type { AuthenticatedUser } from "../identity";
import { DuplicateAccountError, type TokenVault } from "../vault";
import type { GoogleAccountRecord } from "../vault/store";
import { TOKEN_ENDPOINT } from "./oauthConfig";

/** The iOS client id this backend accepts; null = native auth disabled. */
export function iosOAuthClientId(): string | null {
  const id = process.env.XAVIOUR_IOS_OAUTH_CLIENT_ID?.trim();
  return id && /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(id) ? id : null;
}

export function mobileAuthEnabled(): boolean {
  return iosOAuthClientId() !== null;
}

/**
 * Google's redirect for an installed iOS client is the REVERSED client id as
 * a URL scheme. Derived here (never trusted from the request) so the exchange
 * can only ever complete a flow that started against our own client.
 */
export function expectedRedirectUri(clientId: string): string {
  const [head] = clientId.split(".apps.googleusercontent.com");
  return `com.googleusercontent.apps.${head}:/oauth2redirect`;
}

export interface MobileExchangeInput {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  nonce: string;
}

export type MobileExchangeFailure =
  | "disabled"
  | "invalid_request"
  | "redirect_mismatch"
  | "exchange_failed"
  | "identity_missing"
  | "nonce_mismatch"
  | "email_unverified"
  | "not_admitted"
  | "duplicate_account"
  | "no_refresh_token";

export type MobileExchangeResult =
  | { ok: true; user: AuthenticatedUser; account: GoogleAccountRecord; email: string; accessToken: string; expiresInSeconds: number }
  | { ok: false; failure: MobileExchangeFailure };

export interface MobileExchangeDeps {
  vault: TokenVault;
  /**
   * The Early Access capacity gate — the SAME atomic decision the web sign-in makes
   * (server/identity/earlyAccess.ts → early_access_admit): an admitted identity always
   * gets in, a new one only while a place is free (the allowlist is only the override).
   * It also creates the tenant/user rows, so a refusal leaves nothing behind.
   */
  admit: (user: AuthenticatedUser, verifiedEmail: string) => Promise<{ admitted: boolean }>;
  /** Deterministic tenant/user derivation shared with the web sign-in (one tenant per Google sub). */
  identityIdsFor: (googleSub: string) => { tenantId: string; userId: string };
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Test seam for the accepted client; production reads the env switch. */
  clientId?: string | null;
}

const CODE_RE = /^[A-Za-z0-9._\/-]{10,512}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const NONCE_RE = /^[A-Za-z0-9._~-]{16,128}$/;

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export class MobileExchangeFlow {
  private readonly deps: MobileExchangeDeps;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(deps: MobileExchangeDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? Date.now;
  }

  async exchange(input: MobileExchangeInput): Promise<MobileExchangeResult> {
    const clientId = this.deps.clientId === undefined ? iosOAuthClientId() : this.deps.clientId;
    if (!clientId) return { ok: false, failure: "disabled" };

    if (!CODE_RE.test(input.code) || !VERIFIER_RE.test(input.codeVerifier) || !NONCE_RE.test(input.nonce)) {
      return { ok: false, failure: "invalid_request" };
    }
    // The redirect is derived from OUR client, never accepted from the phone.
    const redirectUri = expectedRedirectUri(clientId);
    if (input.redirectUri !== redirectUri) return { ok: false, failure: "redirect_mismatch" };

    // Installed-app exchange: client id + PKCE verifier, no client secret.
    const res = await this.fetchImpl(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: input.code,
        client_id: clientId,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
        code_verifier: input.codeVerifier,
      }),
    });
    if (!res.ok) {
      // Google's error CODE (e.g. invalid_grant, redirect_uri_mismatch) is
      // not secret and is the one thing that explains a failed exchange.
      let code = "";
      try { code = String(((await res.json()) as { error?: string }).error ?? ""); } catch { /* non-JSON */ }
      console.warn(`[mobile-auth] google token endpoint ${res.status} ${code.replace(/[^a-z_]/gi, "").slice(0, 40)}`);
      return { ok: false, failure: "exchange_failed" };
    }
    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
      refresh_token?: string;
      scope?: string;
      id_token?: string;
    };
    if (!data.access_token || !data.id_token) return { ok: false, failure: "exchange_failed" };

    // The ID token arrived over TLS from Google's token endpoint in the same
    // exchange (same trust argument as the web flows); issuer, audience,
    // expiry and nonce are still checked so a token minted for ANY other
    // client — including the production web client — is refused.
    const claims = decodeJwtPayload(data.id_token);
    const sub = typeof claims?.sub === "string" ? claims.sub : null;
    const email = typeof claims?.email === "string" ? claims.email.toLowerCase() : "";
    const iss = claims?.iss;
    if (!sub || (iss !== "https://accounts.google.com" && iss !== "accounts.google.com") || claims?.aud !== clientId) {
      return { ok: false, failure: "identity_missing" };
    }
    if (typeof claims?.exp === "number" && claims.exp * 1000 < this.now()) {
      return { ok: false, failure: "identity_missing" };
    }
    if (claims?.nonce !== input.nonce) return { ok: false, failure: "nonce_mismatch" };
    if (claims?.email_verified !== true || !email) return { ok: false, failure: "email_unverified" };
    const ids = this.deps.identityIdsFor(sub);
    const user: AuthenticatedUser = { ...ids, sessionId: "mobile-signin" };
    // Same cap as web, same tenant id as web (derived from the Google sub): web and iOS can
    // never count one person twice, and user #11 is refused before any row or vault write.
    if (!(await this.deps.admit(user, email)).admitted) return { ok: false, failure: "not_admitted" };

    const grantedScopes = (data.scope ?? "").split(" ").filter(Boolean);
    try {
      const account = await this.deps.vault.connect(user, {
        googleSub: sub,
        email,
        refreshToken: data.refresh_token ?? null,
        grantedScopes,
        oauthClient: "ios",
      });
      return { ok: true, user, account, email, accessToken: data.access_token, expiresInSeconds: data.expires_in ?? 0 };
    } catch (err) {
      if (err instanceof DuplicateAccountError) return { ok: false, failure: "duplicate_account" };
      if (err instanceof Error && /refresh token/.test(err.message)) return { ok: false, failure: "no_refresh_token" };
      throw err;
    }
  }
}
