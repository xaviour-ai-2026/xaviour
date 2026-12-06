/**
 * Authorization seam for /api/data (the snapshot + method contract behind the
 * web app and, since Phase 2D, the native app).
 *
 * ONE decision, testable without Next: which caller is this, and may it do
 * what it asked? Two transports resolve to the same AuthenticatedUser through
 * `resolveUser` — the browser session cookie and the opaque mobile bearer —
 * so tenant, user and the durable state behind them are identical whichever
 * client is talking. Nothing here is a second implementation of either.
 *
 * Order matters and is deliberate:
 *  1. Mutations run the same-origin guard BEFORE identity. It refuses any
 *     request carrying a foreign or opaque Origin, whatever credential it
 *     holds. A native URLSession request carries no Origin at all, which the
 *     guard already treats as "not a browser" — the bearer is not ambient, so
 *     there is no CSRF surface to protect on that transport.
 *  2. Identity comes ONLY from `resolveUser` (cookie first, then bearer). No
 *     anonymous fallback: a missing or dead credential is a 401 on both.
 *  3. A bearer that also arrives with a session cookie is not a mixed-
 *     credential request: the cookie wins (it is the first transport tried),
 *     exactly as on every other authenticated route.
 */
import { resolveUser, scopeDenied, type AuthenticatedUser } from "./index";
import { rejectCrossOrigin } from "./sameOrigin";

export type DataAuthorization = { user: AuthenticatedUser; transport: "cookie" | "bearer" } | { error: Response };

/** Which transport carried the credential — for logging/tests only, never for policy. */
function transportOf(request: Request): "cookie" | "bearer" {
  return request.headers.get("cookie") ? "cookie" : "bearer";
}

/**
 * Resolve the caller for a snapshot read or a method call.
 * `mutation: true` (POST) adds the same-origin guard in front of identity.
 */
export async function authorizeDataRequest(request: Request, opts: { mutation: boolean }): Promise<DataAuthorization> {
  if (opts.mutation) {
    const denied = rejectCrossOrigin(request); // same-origin guard: refuse cross-site POSTs before any work
    if (denied) return { error: denied };
  }
  const user = await resolveUser(request);
  // XAV-101: a valid app token outside its scopes is told so; everything else is "no session" as before.
  if (!user) return { error: scopeDenied(request) ? Response.json({ error: "insufficient_scope" }, { status: 403 }) : Response.json({ error: "No session." }, { status: 401 }) };
  return { user, transport: transportOf(request) };
}
