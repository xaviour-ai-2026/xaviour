/**
 * One place that answers "does this failure mean the owner must reconnect Google?".
 *
 * Why by NAME and not `instanceof`: Next compiles the server into several bundles and each gets its own copy of the
 * error classes, while the token broker and the vault are single shared instances (globalThis). An error thrown by the
 * broker that one bundle created is therefore NOT an `instanceof` the class another bundle imported. In production
 * that turned every expired grant into a 500 ("Gmail could not be read just now") although the routes checked for it
 * (28 Nov 2026, rev 128: 7 copies of ReconnectRequiredError in the build). A name survives bundling; a class does not.
 *
 * This file must stay free of imports so every bundle can use it without pulling a class copy in.
 */

const nameOf = (err: unknown): string => (typeof err === "object" && err !== null && typeof (err as { name?: unknown }).name === "string" ? (err as { name: string }).name : "");

/** The Google grant is expired or revoked (token broker / vault). */
export const isReconnectRequired = (err: unknown): boolean => nameOf(err) === "ReconnectRequiredError";

/** The connection lacks a permission this read needs (e.g. calendar was never granted). */
export const isMissingCapability = (err: unknown): boolean => nameOf(err) === "MissingCapabilityError";

/** Google's reasons for a 403 that only the owner can cure by granting access again. Quota and rate-limit 403s are NOT here. */
const AUTH_403 = new Set(["insufficientPermissions", "authError", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"]);

/**
 * Gmail itself refused the token: 401 (the grant was revoked at Google while a cached access token was still in use),
 * or a 403 whose reason is about permission rather than quota. Before this, both surfaced as a 500.
 */
export function isGmailAuthFailure(err: unknown): boolean {
  // Calendar reads carry only a status (calendar.ts): a 401 there is the same refused token.
  if (nameOf(err) === "CalendarApiError") return (err as { status?: unknown }).status === 401;
  if (nameOf(err) !== "GmailApiError") return false;
  const e = err as { status?: unknown; reason?: unknown; isRateLimit?: unknown };
  if (e.status === 401) return true;
  return e.status === 403 && e.isRateLimit !== true && typeof e.reason === "string" && AUTH_403.has(e.reason);
}

/** Any failure the page should answer with "Reconnect Google" instead of "Try again". */
export const needsReconnect = (err: unknown): boolean => isReconnectRequired(err) || isMissingCapability(err) || isGmailAuthFailure(err);

/** The one body every route sends with status 409 for it (the page keys on reconnectRequired). */
export const NOT_CONNECTED = { status: 409 as const, body: { error: "Not connected", reconnectRequired: true as const } };
