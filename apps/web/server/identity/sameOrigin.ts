/**
 * Same-origin guard for state-changing (POST/PUT/PATCH/DELETE) routes that are
 * authenticated by the session cookie. Defence in depth on top of SameSite=Lax:
 * a browser always attaches `Origin` to cross-site and same-site non-GET
 * requests, so a request that carries a foreign `Origin` (or `Origin: null`)
 * was not made by our own pages and is refused before any handler runs.
 *
 * Deliberately NOT applied to Google's OAuth redirects: those are top-level
 * GET navigations to the callback route and carry no Origin of ours.
 *
 * Missing Origin: modern browsers never omit it on a non-GET request, so an
 * absent header means a non-browser client (curl, monitoring) which cannot
 * hold a browser session cookie anyway — the session check still applies. If
 * `Sec-Fetch-Site` is present it is honoured as a second signal.
 */
// Plain Web Response (not NextResponse) so the guard is testable under node:test.
export type OriginCheck = { ok: true } | { ok: false; reason: "foreign_origin" | "null_origin" | "cross_site" };

/** The origin our own pages are served from — production sets XAVIOUR_APP_BASE_URL. */
export function expectedOrigin(requestUrl: string, baseUrl = process.env.XAVIOUR_APP_BASE_URL): string {
  return new URL(baseUrl ?? requestUrl).origin;
}

/** Pure check over the request headers; exported so it can be unit-tested without Next. */
export function checkSameOrigin(headers: Headers, expected: string): OriginCheck {
  const origin = headers.get("origin");
  if (origin !== null) {
    if (origin === "null") return { ok: false, reason: "null_origin" }; // sandboxed / opaque origin
    let parsed: string;
    try {
      parsed = new URL(origin).origin;
    } catch {
      return { ok: false, reason: "foreign_origin" };
    }
    return parsed === expected ? { ok: true } : { ok: false, reason: "foreign_origin" };
  }
  // No Origin: fall back to the fetch-metadata header when a browser sent one.
  const site = headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return { ok: false, reason: "cross_site" };
  return { ok: true };
}

/**
 * Route-level guard: returns a 403 response to send back, or null to proceed.
 * Usage at the top of a handler:  `const denied = rejectCrossOrigin(request); if (denied) return denied;`
 */
export function rejectCrossOrigin(request: Request): Response | null {
  const result = checkSameOrigin(request.headers, expectedOrigin(request.url));
  if (result.ok) return null;
  return Response.json({ error: "Cross-origin request refused." }, { status: 403 });
}
