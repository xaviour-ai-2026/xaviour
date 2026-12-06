/**
 * OAuth environment configuration — the single source of the redirect URI,
 * scope set, and WHICH client credentials to load. Selection is by
 * XAVIOUR_ENV; production values exist structurally but are never exercised
 * in Phase 1 (and the SecretProvider never reads the prod 1Password item
 * unless XAVIOUR_ENV=production is set explicitly).
 */
import { APPROVED_SCOPES } from "../vault";

export const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";

/**
 * The two approved DATA scopes plus the two standard OIDC identity scopes.
 * "openid email" are not Google-data scopes — they only make the token
 * exchange return an ID token, which is how the connection is bound to the
 * stable google `sub` (without them Google omits id_token entirely and the
 * callback fails with "no id_token"). Never broadened beyond this.
 */
export const SCOPES: readonly string[] = [
  "openid",
  "email",
  APPROVED_SCOPES.gmail,
  APPROVED_SCOPES.calendarEvents,
];

export interface OAuthEnvConfig {
  env: "development" | "production";
  redirectUri: string;
}

export function oauthConfig(): OAuthEnvConfig {
  const env = process.env.XAVIOUR_ENV === "production" ? "production" : "development";
  return env === "production"
    ? { env, redirectUri: "https://app.xaviour.ai/api/auth/google/callback" }
    : { env, redirectUri: "http://localhost:3000/api/auth/google/callback" };
}
