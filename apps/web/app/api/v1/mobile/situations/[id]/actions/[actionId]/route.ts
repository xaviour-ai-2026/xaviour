/**
 * POST /api/v1/mobile/situations/:id/actions/:actionId — perform one server-offered action.
 *
 * Body: {version, idempotencyKey?, input?: {draftText?}}. The same-origin guard runs first, then
 * identity from the session only. server/mobile/situationActions.ts re-projects, checks the
 * version, refuses anything it did not offer, and routes Gmail writes through the action engine.
 * Status codes: 400 bad request · 401 no session · 403 not offered · 404 gone · 409 stale,
 * reconnect or refused (body says which) · 200 with the refreshed projection.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import { idKeyFor, projectFor } from "@/server/mobile/situationsService";
import { MobileActionError, performMobileAction, type MobileActionRequest } from "@/server/mobile/situationActions";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";
import { withRequestLocale } from "@/server/i18n/context";

async function handlePOST(request: Request, id: string, actionId: string) {
  const denied = rejectCrossOrigin(request); // refuse cross-site POSTs before any work
  if (denied) return denied;
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });
  let body: MobileActionRequest;
  try {
    body = ((await request.json()) ?? {}) as MobileActionRequest;
    if (typeof body !== "object" || Array.isArray(body)) throw new Error("shape");
  } catch {
    return NextResponse.json({ error: "invalid_request", message: "Body must be JSON." }, { status: 400 });
  }
  try {
    const ctx = await resolveDefaultAccountContext(user);
    const idKey = await idKeyFor(user);
    const result = await performMobileAction({ user, ctx, idKey, project: () => projectFor(user, ctx, idKey) }, id, actionId, body);
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof MobileActionError) return NextResponse.json({ error: err.code, message: err.message }, { status: err.status });
    logInternalError("api/v1/mobile/situations/:id/actions", err);
    return NextResponse.json(internalErrorBody(), { status: 500 });
  }
}


/** A malformed %-escape in the path is a bad request, not a 500. */
function decoded(part: string): string | null {
  try { return decodeURIComponent(part); } catch { return null; }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string; actionId: string }> }) {
  const p = await params;
  const id = decoded(p.id), actionId = decoded(p.actionId);
  if (id === null || actionId === null) return NextResponse.json({ error: "invalid_request", message: "Unknown Situation or action." }, { status: 400 });
  return withRequestLocale(request, await resolveUser(request).catch(() => null), () => handlePOST(request, id, actionId));
}
