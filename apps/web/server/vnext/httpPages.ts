/**
 * The vNext pages and their static files (split from http.ts on 22 Nov 2026, which keeps the JSON API).
 *   GET  /vnext, /            the canvas page, the enrol / onboarding pages, or the redirect to /dock (handleVnextPage)
 *   GET  /vnext/assets/:file  the canvas's static files, by an allow-list of names (handleVnextAsset)
 *   POST /api/vnext/enroll    the enrol page's form (handleVnextEnroll)
 * Same rules as the API: the feature flag first, identity from the session only, private responses, never cached.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { internalErrorResponse } from "../http/internalError";
import { rejectCrossOrigin } from "../identity/sameOrigin";
import { betaOnboardingOn, betaOpen, dockDefaultOn, vnextFeatureOn, v4Pairs } from "./gate";
import { betaCap, enrollPageHtml, type EnrollResult } from "./beta";
import { onboardingPageHtml, type OnboardingState } from "./onboarding";
import { CSP, defaultDeps, hasAccess, notFoundText, PRIVATE, type VnextDeps } from "./http";

const json = (status: number, body: unknown) => Response.json(body, { status, headers: PRIVATE });
const notFoundJson = () => json(404, { error: "not_found" });

const ASSETS: Record<string, string> = {
  "app.js": "text/javascript; charset=utf-8", "layout.js": "text/javascript; charset=utf-8", "orbit.js": "text/javascript; charset=utf-8",
  "app.css": "text/css; charset=utf-8", "canvas.css": "text/css; charset=utf-8",
};

/** The page markup with its asset paths under /vnext/assets and the session endpoint named for the client. */
export function pageHtml(html: string): string {
  let out = html.replace('<html lang="en">', '<html lang="en" data-session="/api/vnext/session">');
  for (const file of Object.keys(ASSETS)) out = out.replace(`="${file}"`, `="/vnext/assets/${file}"`);
  return out;
}

const ENROLL_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
/**
 * POST /api/vnext/enroll: the enrol page's form (or a JSON client). Same-origin, session only, no body is trusted: the
 * identity and the account come from the session and the vault. Full → back to the enrol page, which says so; a JSON
 * caller gets 409 { error: "beta_full" }. Closed beta → 404 like every other vNext route.
 */
export async function handleVnextEnroll(request: Request, deps: VnextDeps = defaultDeps()): Promise<Response> {
  if (!vnextFeatureOn(deps.env) || !betaOpen(deps.env)) return notFoundJson();
  const denied = rejectCrossOrigin(request);
  if (denied) return denied;
  const wantsJson = (request.headers.get("content-type") ?? "").startsWith("application/json");
  try {
    const user = await deps.apiUser(request);
    if (!user) return wantsJson ? json(401, { error: "No session." }) : redirect("/");
    const r: EnrollResult = deps.enroll ? await deps.enroll(user) : { ok: false, reason: "closed", seatsUsed: 0 };
    if (r.ok) console.log(`[funnel] enrolled created=${r.created} tenant=${user.tenantId}`);
    if (r.ok && r.created && deps.kick) await deps.kick(user); // the first read starts now, not at the first canvas poll
    if (wantsJson) return r.ok ? json(200, { enrolled: true, created: r.created }) : json(r.reason === "closed" ? 404 : 409, { error: r.reason === "full" ? "beta_full" : r.reason, message: r.reason === "full" ? "Early beta is currently full." : r.reason === "not_connected" ? "Connect your mailbox first." : "Not found." });
    const to = r.ok ? "/" : r.reason === "not_connected" ? "/?beta=not_connected" : "/?beta=full";
    return new Response(null, { status: 303, headers: { ...PRIVATE, location: to } });
  } catch (err) {
    return internalErrorResponse("vnext", err);
  }
}

/**
 * GET /vnext. Signed out: 401 with a plain page that links to the app's sign-in; never a redirect into `/` (the main
 * app's page tree is a different code path, and in development compiling it can take the whole server down: beta
 * blocker 3). Signed in but not allowed: 404, as if the page did not exist.
 */
/**
 * The canvas page. `/` is rewritten here (next.config, by session cookie) with root = true: that is the canonical app.
 *   signed out (a stale cookie)        → 303 to / with the session cookies cleared, so the landing renders
 *   access (allow-list or enrolled)    → the canvas; with XAVIOUR_DOCK_DEFAULT=on → 303 /dock (V4 list: ?view=canvas keeps the canvas)
 *   admitted, not enrolled, beta open  → the enrol page ("Join the Xaviour early beta")
 *   no access, beta closed             → 303 /classic (the previous app) — never a 404 on the root
 * `/vnext` itself (root = false) is kept for old links only: it redirects to / so one URL serves one experience.
 * Nothing here trusts the request: identity is the session, access is the gate plus the enrolment table.
 */
export async function handleVnextPage(request: Request, deps: VnextDeps = defaultDeps(), opts: { root?: boolean } = {}): Promise<Response> {
  const root = opts.root === true;
  if (!vnextFeatureOn(deps.env)) return root ? redirect("/classic") : notFoundText();
  if (!root) return redirect("/" + (new URL(request.url).search || ""));
  try {
    const user = await deps.pageUser(request);
    if (!user) {
      const r = redirect("/");
      for (const c of ["xav_session", "xav_dev_session"]) r.headers.append("set-cookie", `${c}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
      return r;
    }
    // Beta onboarding (td77, behind XAVIOUR_BETA_ONBOARDING): enrolled → Dock; not connected → Welcome/Connect;
    // connected, not enrolled → Join (the same capped enrol form) or Full. Off: the paths below, unchanged.
    if (betaOnboardingOn(deps.env)) {
      if (await hasAccess(user, deps)) return redirect("/dock");
      if (!betaOpen(deps.env)) return redirect("/classic");
      const page = (state: OnboardingState) => new Response(onboardingPageHtml(state), { status: 200, headers: { ...PRIVATE, "content-type": "text/html; charset=utf-8", "content-security-policy": ENROLL_CSP, "x-content-type-options": "nosniff" } });
      // Seats first: nobody is asked to grant Gmail access for a place that does not exist.
      const seatsUsed = deps.seatsUsed ? await deps.seatsUsed(user) : 0, cap = betaCap(deps.env);
      const conn = deps.connection ? await deps.connection(user) : "connected";
      if (seatsUsed >= cap) return page({ kind: "full", cap, connected: conn === "connected" });
      if (conn !== "connected") return page({ kind: conn === "never" ? "connect" : "reconnect", error: new URL(request.url).searchParams.get("connect") === "error" });
      return page({ kind: "join", seatsLeft: cap - seatsUsed, cap });
    }
    if (!(await hasAccess(user, deps))) {
      if (!betaOpen(deps.env)) return redirect("/classic");
      const seatsUsed = deps.seatsUsed ? await deps.seatsUsed(user) : 0, cap = betaCap(deps.env);
      const full = seatsUsed >= cap, notConnected = new URL(request.url).searchParams.get("beta") === "not_connected";
      return new Response(enrollPageHtml({ full, notConnected, seatsUsed, cap }), { status: 200, headers: { ...PRIVATE, "content-type": "text/html; charset=utf-8", "content-security-policy": ENROLL_CSP, "x-content-type-options": "nosniff" } });
    }
    // Dock as the default app (td79): users with access go to /dock. The older canvas stays reachable as a fallback at
    // /?view=canvas for the V4 list only (the operator), never for anyone else.
    if (dockDefaultOn(deps.env)) {
      const canvasFallback = new URL(request.url).searchParams.get("view") === "canvas" && v4Pairs(deps.env).has(`${user.tenantId}:${user.userId}`);
      if (!canvasFallback) return redirect("/dock");
    }
    const html = await readFile(path.join(deps.webDir, "index.html"), "utf8");
    return new Response(pageHtml(html), { headers: { ...PRIVATE, "content-type": "text/html; charset=utf-8", "content-security-policy": CSP } });
  } catch (err) {
    return internalErrorResponse("vnext", err);
  }
}
const redirect = (to: string) => new Response(null, { status: 303, headers: { ...PRIVATE, location: to } });

/** GET /vnext/assets/:file. Only the four canvas files, only for an allowed session. */
export async function handleVnextAsset(request: Request, file: string, deps: VnextDeps = defaultDeps()): Promise<Response> {
  if (!vnextFeatureOn(deps.env) || !Object.hasOwn(ASSETS, file)) return notFoundText();
  try {
    if (!(await hasAccess(await deps.pageUser(request), deps))) return notFoundText();
    const text = await readFile(path.join(deps.webDir, file), "utf8");
    return new Response(text, { headers: { ...PRIVATE, "content-type": ASSETS[file]!, "content-security-policy": CSP } });
  } catch (err) {
    return internalErrorResponse("vnext/assets", err);
  }
}
