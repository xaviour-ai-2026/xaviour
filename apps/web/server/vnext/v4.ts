/**
 * The V4 Intelligence Canvas (vnext/web/v4), served beside the current canvas and never instead of it.
 *   GET /v4                   the V4 page, for a user who has vNext access AND is on the V4 list
 *   GET /v4/assets/:file      its static files, by an allow-list of names, same rule
 * The V4 list is XAVIOUR_VNEXT_V4_USERS: comma-separated "tenantId:userId" pairs, the same exact-pair format as the vNext
 * allow-list (a user id alone, a wildcard or a malformed entry never matches). Off for everyone when unset. V4 talks only
 * to the existing /api/vnext/* and /api/data endpoints, so identity, authorization and approval-before-send are the
 * existing ones; this file adds no data path. Everyone else gets 404, as if the page did not exist.
 *   GET /dock, /dock/assets/:file   Dock & Focus (vnext/web/dock), the approved calm layout over the same data: same
 *                                   gate and list as V4, its own allow-listed files, and it loads V4's API binding
 *                                   (/v4/assets/v4-api.js) rather than a copy of it.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AuthenticatedUser } from "../identity";
import { internalErrorResponse } from "../http/internalError";
import { CSP, defaultDeps, hasAccess, notFoundText, PRIVATE, type VnextDeps } from "./http";
import { betaOnboardingOn, dockDefaultOn, v4Pairs, vnextFeatureOn } from "./gate";
import { briefPageFor } from "./briefShadow";

type Env = Record<string, string | undefined>;

/** The V4 static files. Anything else under /v4/assets is 404. */
export const V4_ASSETS: Record<string, string> = {
  "v4.css": "text/css; charset=utf-8",
  ...Object.fromEntries(["orb-engine.js", "v4-api.js", "v4.js", "v4-focus.js", "v4-handled.js", "v4-compose.js", "v4-orb.js"].map((f) => [f, "text/javascript; charset=utf-8"])),
};

export { v4Pairs }; // defined in gate.ts so http.ts can use it without an import cycle

/** V4 needs vNext access (gate, allow-list or beta enrolment) and an explicit V4 pair. */
export async function v4Access(user: AuthenticatedUser | null, deps: VnextDeps): Promise<boolean> {
  if (!user) return false;
  // Dock as default (or beta onboarding): Dock & Focus is the app for every user with access (hasAccess below);
  // otherwise the V4 list only.
  if (!dockDefaultOn(deps.env) && !v4Pairs(deps.env).has(`${user.tenantId}:${user.userId}`)) return false;
  return hasAccess(user, deps);
}

/** The V4 canvas itself (/v4) is the V4 list's only, with or without beta onboarding: the flag opens Dock, not V4. */
async function v4ListAccess(user: AuthenticatedUser | null, deps: VnextDeps): Promise<boolean> {
  return !!user && v4Pairs(deps.env).has(`${user.tenantId}:${user.userId}`) && hasAccess(user, deps);
}

/** The page with its asset paths under /v4/assets and the session endpoint named for the client (as the canvas does). */
export function v4PageHtml(html: string): string {
  let out = html.replace('<html lang="en">', '<html lang="en" data-session="/api/vnext/session">');
  for (const file of Object.keys(V4_ASSETS)) out = out.replace(`="${file}"`, `="/v4/assets/${file}"`);
  return out;
}

const v4Dir = (deps: VnextDeps) => path.join(deps.webDir, "v4");

/** GET /v4. No access (or flag off) → 404; signed out → 303 to / (the landing signs you in). */
export async function handleV4Page(request: Request, deps: VnextDeps = defaultDeps()): Promise<Response> {
  if (!vnextFeatureOn(deps.env) || v4Pairs(deps.env).size === 0) return notFoundText();
  try {
    const user = await deps.pageUser(request);
    if (!user) return new Response(null, { status: 303, headers: { ...PRIVATE, location: "/" } });
    if (!(await v4ListAccess(user, deps))) return notFoundText();
    const html = await readFile(path.join(v4Dir(deps), "index.html"), "utf8");
    return new Response(v4PageHtml(html), { headers: { ...PRIVATE, "content-type": "text/html; charset=utf-8", "content-security-policy": CSP } });
  } catch (err) {
    return internalErrorResponse("v4", err);
  }
}

/** GET /v4/assets/:file. Only the allow-listed files, only for a V4 session. */
export async function handleV4Asset(request: Request, file: string, deps: VnextDeps = defaultDeps()): Promise<Response> {
  if (!vnextFeatureOn(deps.env) || !Object.hasOwn(V4_ASSETS, file)) return notFoundText();
  try {
    // Dock loads V4's API binding (v4-api.js) from here, so Dock users may fetch that one file; the rest stays V4-list only.
    const user = await deps.pageUser(request);
    if (!(await (file === "v4-api.js" ? v4Access(user, deps) : v4ListAccess(user, deps)))) return notFoundText();
    const text = await readFile(path.join(v4Dir(deps), file), "utf8");
    return new Response(text, { headers: { ...PRIVATE, "content-type": V4_ASSETS[file]!, "content-security-policy": CSP } });
  } catch (err) {
    return internalErrorResponse("v4/assets", err);
  }
}

/** The Dock & Focus static files. Anything else under /dock/assets is 404. */
export const DOCK_ASSETS: Record<string, string> = {
  "dock.css": "text/css; charset=utf-8", "dock-calm.css": "text/css; charset=utf-8",
  "brief.css": "text/css; charset=utf-8", "brief-focus.css": "text/css; charset=utf-8", "brief-views.css": "text/css; charset=utf-8",
  ...Object.fromEntries(["brief.js", "brief-island.js", "brief-day.js", "brief-reader.js", "brief-focus.js", "brief-views.js", "brief-tidy.js", "brief-tune.js", "brief-ask.js", "brief-lumen.js", "brief-orb.js", "dock-logic.js", "dock-brief.js", "dock-calm.js", "dock.js", "dock-focus.js", "dock-compose.js", "dock-tidy.js", "dock-account.js"].map((f) => [f, "text/javascript; charset=utf-8"])),
};
export function dockPageHtml(html: string): string {
  let out = html.replace('<html lang="en">', '<html lang="en" data-session="/api/vnext/session">');
  for (const file of Object.keys(DOCK_ASSETS)) out = out.replace(`="${file}"`, `="/dock/assets/${file}"`);
  return out;
}
const dockDir = (deps: VnextDeps) => path.join(deps.webDir, "dock");

/** GET /dock. The same rule as /v4: no access (or flag off) → 404; signed out → 303 to /. */
export async function handleDockPage(request: Request, deps: VnextDeps = defaultDeps()): Promise<Response> {
  if (!vnextFeatureOn(deps.env) || (v4Pairs(deps.env).size === 0 && !dockDefaultOn(deps.env))) return notFoundText();
  try {
    const user = await deps.pageUser(request);
    if (!user) return new Response(null, { status: 303, headers: { ...PRIVATE, location: "/" } });
    // Dock as default / beta onboarding: anyone not yet in belongs on / (Welcome / Join / enrol page), not a 404.
    if (!(await v4Access(user, deps))) return dockDefaultOn(deps.env) ? new Response(null, { status: 303, headers: { ...PRIVATE, location: "/" } }) : notFoundText();
    // Phase 6: the pilot owner gets the Brief page; ?classic=1 keeps the Calm Dock one click away.
    const brief = briefPageFor(user, deps.env) && new URL(request.url).searchParams.get("classic") !== "1";
    const html = await readFile(path.join(dockDir(deps), brief ? "brief.html" : "index.html"), "utf8");
    return new Response(dockPageHtml(html), { headers: { ...PRIVATE, "content-type": "text/html; charset=utf-8", "content-security-policy": CSP } });
  } catch (err) {
    return internalErrorResponse("dock", err);
  }
}

/** GET /dock/assets/:file. Only the allow-listed files, only for a V4 session. */
export async function handleDockAsset(request: Request, file: string, deps: VnextDeps = defaultDeps()): Promise<Response> {
  if (!vnextFeatureOn(deps.env) || !Object.hasOwn(DOCK_ASSETS, file)) return notFoundText();
  try {
    if (!(await v4Access(await deps.pageUser(request), deps))) return notFoundText();
    const text = await readFile(path.join(dockDir(deps), file), "utf8");
    return new Response(text, { headers: { ...PRIVATE, "content-type": DOCK_ASSETS[file]!, "content-security-policy": CSP } });
  } catch (err) {
    return internalErrorResponse("dock/assets", err);
  }
}
