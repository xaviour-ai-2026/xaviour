/**
 * Google IDENTITY sign-in ("Continue with Google") — authentication only.
 *
 * A deliberately thin sibling of OAuthFlow (connect): same signed state, same
 * PKCE, same cookie-carried transaction, same TLS-direct claim handling — but it
 * asks ONLY for `openid email` (no restricted scopes, no offline access, no
 * refresh token, nothing stored), and instead of binding a mailbox to an
 * existing session it RESOLVES who is signing in. Authorization (the invite
 * allowlist) and provisioning stay with the caller — this module answers
 * "which verified Google identity completed the flow", nothing more.
 *
 * Pre-session binding: there is no session yet, so the state binds to a
 * random NONCE the start route sets as a short-lived HttpOnly cookie —
 * a stolen redirect cannot be completed in a browser that never started one.
 * Both flows share one redirect URI; the state payload's `f:"si"` marker is
 * how the callback route tells them apart.
 */
import { createHash, randomBytes } from "node:crypto";
import { deriveSigningKey, signPayload, verifyPayload } from "../crypto";
import { getSecretProvider } from "../secrets";
import { AUTH_ENDPOINT, TOKEN_ENDPOINT, oauthConfig } from "./oauthConfig";
import { TXN_TTL_MS } from "./txnStore";

/** Identity claims only — never a restricted scope, never offline access. */
const SIGNIN_SCOPES = ["openid", "email"] as const;

export interface SigninStatePayload {
  txn: string;
  sid: string; // the pre-session nonce
  exp: number;
  f: "si";
}

export type SigninFailure =
  | "missing_state"
  | "invalid_state"
  | "expired_state"
  | "replayed_state"
  | "nonce_mismatch"
  | "missing_code"
  | "google_error"
  | "exchange_failed"
  | "identity_missing"
  | "email_unverified";

export type SigninResult =
  | { ok: true; sub: string; email: string }
  | { ok: false; failure: SigninFailure };

/**
 * The transaction (nonce + PKCE verifier) travels in a signed HttpOnly cookie
 * instead of server memory: production runs 1–N ECS tasks with rolling
 * deploys, so /start and /callback are NOT guaranteed to hit the same
 * process — a memory store there loses the verifier mid-consent and bounces
 * the user back to sign-in. The cookie is stateless and task-independent.
 * Single-use comes from clearing the cookie on callback plus Google's own
 * single-use authorization code.
 */
export interface SigninTxnCookie {
  n: string; // nonce (mirrored in the signed state's `sid`)
  v: string; // PKCE code_verifier — HttpOnly, signed, 10-min TTL
  exp: number;
}

const b64urlSha256 = (s: string) => createHash("sha256").update(s).digest("base64url");

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export interface SigninFlowDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class SigninFlow {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(deps: SigninFlowDeps = {}) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? Date.now;
  }

  /** Fresh pre-session nonce for the start route's short-lived cookie. */
  static mintNonce(): string {
    return randomBytes(16).toString("hex");
  }

  /**
   * Build the Google authorization URL for a sign-in bound to `nonce`, plus
   * the signed txn cookie VALUE the start route must set (HttpOnly, lax).
   */
  async beginSignin(nonce: string): Promise<{ url: string; txnCookie: string }> {
    const clientId = await getSecretProvider().get("google_oauth_client_id");
    if (!clientId) throw new Error("Google OAuth client credentials missing from the secret store.");
    const codeVerifier = randomBytes(48).toString("base64url");
    const exp = this.now() + TXN_TTL_MS;
    const txnCookie = signPayload(
      { n: nonce, v: codeVerifier, exp } satisfies SigninTxnCookie,
      await deriveSigningKey("signin-txn"),
    );
    const stateKey = await deriveSigningKey("oauth-state");
    const state = signPayload(
      { txn: b64urlSha256(codeVerifier), sid: nonce, exp, f: "si" } satisfies SigninStatePayload,
      stateKey,
    );
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: oauthConfig().redirectUri,
      response_type: "code",
      scope: SIGNIN_SCOPES.join(" "),
      prompt: "select_account", // identity choice, not consent — no offline access
      state,
      code_challenge: b64urlSha256(codeVerifier),
      code_challenge_method: "S256",
      include_granted_scopes: "false",
    });
    return { url: `${AUTH_ENDPOINT}?${params}`, txnCookie };
  }

  /**
   * Validate state/nonce/PKCE, exchange the code, return the VERIFIED identity.
   * `txnCookieValue` is the raw signed cookie the start route set; it carries
   * the nonce AND the PKCE verifier (no server-side store, task-independent).
   */
  async handleCallback(txnCookieValue: string | null, params: URLSearchParams): Promise<SigninResult> {
    if (params.get("error")) return { ok: false, failure: "google_error" };
    const state = params.get("state");
    if (!state) return { ok: false, failure: "missing_state" };
    const stateKey = await deriveSigningKey("oauth-state");
    const payload = verifyPayload<SigninStatePayload>(state, stateKey);
    if (!payload?.txn || !payload.sid || payload.f !== "si") return { ok: false, failure: "invalid_state" };
    if (payload.exp < this.now()) return { ok: false, failure: "expired_state" };

    const txn = txnCookieValue
      ? verifyPayload<SigninTxnCookie>(txnCookieValue, await deriveSigningKey("signin-txn"))
      : null;
    // No/invalid/expired cookie: the browser that arrives here never started
    // this flow (or took too long) — same treatment as a replay.
    if (!txn?.n || !txn.v || typeof txn.exp !== "number" || txn.exp < this.now()) {
      return { ok: false, failure: "replayed_state" };
    }
    // State and cookie must describe the SAME transaction: nonce matches, and
    // the state's txn id is the hash of the cookie's verifier.
    if (payload.sid !== txn.n) return { ok: false, failure: "nonce_mismatch" };
    if (payload.txn !== b64urlSha256(txn.v)) return { ok: false, failure: "invalid_state" };

    const code = params.get("code");
    if (!code) return { ok: false, failure: "missing_code" };

    const secrets = getSecretProvider();
    const [clientId, clientSecret] = await Promise.all([
      secrets.get("google_oauth_client_id"),
      secrets.get("google_oauth_client_secret"),
    ]);
    if (!clientId || !clientSecret) throw new Error("Google OAuth client credentials missing.");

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
    if (!res.ok) return { ok: false, failure: "exchange_failed" };
    const data = (await res.json()) as { id_token?: string };
    if (!data.id_token) return { ok: false, failure: "exchange_failed" };

    const claims = decodeJwtPayload(data.id_token);
    const sub = typeof claims?.sub === "string" ? claims.sub : null;
    const email = typeof claims?.email === "string" ? claims.email.toLowerCase() : "";
    const iss = claims?.iss;
    const aud = claims?.aud;
    if (!sub || (iss !== "https://accounts.google.com" && iss !== "accounts.google.com") || aud !== clientId) {
      return { ok: false, failure: "identity_missing" };
    }
    // An unverified email must never satisfy an email-based allowlist.
    if (claims?.email_verified !== true || !email) return { ok: false, failure: "email_unverified" };

    return { ok: true, sub, email };
  }
}
