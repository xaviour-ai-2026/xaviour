/**
 * The ONE decision "does this user have a LIVE Gmail/Calendar grant?", shared
 * by the identity callback (where to send a freshly signed-in user) and the
 * root page (which screen to render). The database says only that a grant
 * was stored; Google is the authority. A stored grant is validated through
 * the token broker — one refresh per token lifetime, cached — so a grant
 * revoked from the user's Google Account fails with invalid_grant and becomes
 * a deterministic reconnect state BEFORE any mailbox data is claimed live.
 * Any other failure (network, Google outage) keeps "connected": it must not
 * bounce a healthy user into consent.
 *
 * Routing after identity sign-in (Google's documented unverified-app flow):
 *   live grant     → the app, no redundant consent
 *   anything else  → straight into the data OAuth start, so the next screen
 *                    is Google's own warning + consent, never a Xaviour page.
 */
import type { AuthenticatedUser } from "./index";
import type { GoogleAccountRecord } from "../vault/store";
import { connectionStateOf, type GoogleConnectionState } from "../vault";
import { isReconnectRequired } from "../google/reconnect";

export interface ConnectionDeps {
  listAccounts(user: AuthenticatedUser): Promise<GoogleAccountRecord[]>;
  /** Broker access: resolves an access token or throws ReconnectRequiredError. */
  accessTokenFor(account: GoogleAccountRecord): Promise<string>;
}

export const healthyAccount = (a: GoogleAccountRecord) => !a.revokedAt && !a.reconnectRequiredAt && Boolean(a.encryptedRefreshToken);

export async function resolveLiveConnection(user: AuthenticatedUser, deps: ConnectionDeps): Promise<GoogleConnectionState> {
  const accounts = await deps.listAccounts(user);
  const state = connectionStateOf(accounts);
  if (state !== "connected") return state;
  const healthy = accounts.find(healthyAccount);
  if (!healthy) return "reconnect_required";
  try {
    await deps.accessTokenFor(healthy);
    return "connected";
  } catch (err) {
    return isReconnectRequired(err) ? "reconnect_required" : "connected";
  }
}

/** Where the identity callback sends a signed-in user. */
export const DATA_OAUTH_START = "/api/auth/google/start";
export function signinDestination(state: GoogleConnectionState, env: Record<string, string | undefined> = process.env): string {
  if (state === "connected") return "/";
  // Beta onboarding (td77): the root shows Welcome + the connect disclosure first; its button starts the same data OAuth.
  return env.XAVIOUR_BETA_ONBOARDING === "on" ? "/" : DATA_OAUTH_START;
}
