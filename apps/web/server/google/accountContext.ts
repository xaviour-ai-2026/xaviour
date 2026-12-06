/**
 * GoogleAccountContext — the explicit per-account handle every Google client
 * call requires. Carries the vault record (identity + capabilities) and
 * resolves access tokens through the shared broker; there is no module-global
 * token anywhere, so concurrent users cannot cross.
 *
 * `resolveDefaultAccountContext(user)` bridges the Phase-1 single-account UI:
 * it picks the user's one usable connected account. Capability checks fail
 * closed with a typed error instead of opaque Google 403s.
 */
import { getVault, ReconnectRequiredError, capabilitiesOf, type AccountCapabilities } from "../vault";
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountRecord } from "../vault/store";
import { TokenBroker } from "./tokenBroker";

export class MissingCapabilityError extends Error {
  readonly capability: keyof AccountCapabilities;
  constructor(capability: keyof AccountCapabilities) {
    super(`This Google connection was not granted the "${capability}" permission — reconnect to grant it.`);
    this.name = "MissingCapabilityError";
    this.capability = capability;
  }
}

export interface GoogleAccountContext {
  readonly account: GoogleAccountRecord;
  readonly capabilities: AccountCapabilities;
  accessToken(): Promise<string>;
  /**
   * Google answered 401 for the token just used: forget the cached one, so the next call asks Google again. If the
   * grant is gone that refresh says so (the account is then marked "reconnect required" and the header agrees with
   * the cards); if only the token was stale, the next call simply works. Optional: test contexts need not have it.
   */
  tokenRefused?(): void;
  /** Throws MissingCapabilityError when the scope was not actually granted. */
  requireCapability(cap: keyof AccountCapabilities): void;
}

// globalThis so every Next route shares ONE broker: disconnect must evict the
// same cache other routes read (per-route module copies would defeat that).
const g = globalThis as { __xaviourBroker?: TokenBroker | null };
let broker: TokenBroker | null = g.__xaviourBroker ?? null;

/** Test seam: swap the broker (e.g. one wired to a fake fetch). */
export function injectBrokerForTests(b: TokenBroker | null): void {
  broker = b;
  g.__xaviourBroker = b;
}

export async function getBroker(): Promise<TokenBroker> {
  if (!broker) broker = g.__xaviourBroker ??= new TokenBroker(await getVault());
  return broker;
}

export function contextFor(account: GoogleAccountRecord, b: TokenBroker): GoogleAccountContext {
  const capabilities = capabilitiesOf(account);
  return {
    account,
    capabilities,
    accessToken: () => b.accessTokenFor(account),
    tokenRefused: () => b.evict(account.id),
    requireCapability(cap) {
      if (!capabilities[cap]) throw new MissingCapabilityError(cap);
    },
  };
}

/**
 * The signed-in user's single usable Google connection, or null when none.
 * Reconnect-required/revoked accounts are excluded — callers surface a
 * controlled "reconnect" state rather than attempting doomed API calls.
 */
export async function resolveDefaultAccountContext(
  user: AuthenticatedUser,
): Promise<GoogleAccountContext | null> {
  const vaultInstance = await getVault();
  const accounts = await vaultInstance.listAccounts(user);
  const usable = accounts.find((a) => !a.revokedAt && !a.reconnectRequiredAt && a.encryptedRefreshToken);
  if (!usable) return null;
  return contextFor(usable, await getBroker());
}

export { ReconnectRequiredError };
