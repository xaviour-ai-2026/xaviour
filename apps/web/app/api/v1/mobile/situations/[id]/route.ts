/**
 * GET /api/v1/mobile/situations/:id — the detail sheet's deeper layer for one Situation (or the
 * Live Now item): verified state, evidence, timeline, calendar, people, sources, prepared text.
 * Fetched on demand so the main projection stays compact; bounded reads, nothing stored.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import { idKeyFor, projectFor } from "@/server/mobile/situationsService";
import { situationDetail } from "@/server/mobile/situationDetail";
import { SITUATION_ID } from "@/server/mobile/situations";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";
import { withRequestLocale } from "@/server/i18n/context";

async function handleGET(request: Request, id: string) {
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });
  if (!SITUATION_ID.test(id)) return NextResponse.json({ error: "Unknown Situation." }, { status: 400 });
  try {
    const ctx = await resolveDefaultAccountContext(user);
    const idKey = await idKeyFor(user);
    const { snapshot, projection } = await projectFor(user, ctx, idKey);
    const detail = await situationDetail(user, ctx, snapshot, projection, id, idKey);
    if (!detail) return NextResponse.json({ error: "gone", message: "This has already moved on." }, { status: 404 });
    return NextResponse.json(detail, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    logInternalError("api/v1/mobile/situations/:id", err);
    return NextResponse.json(internalErrorBody(), { status: 500 });
  }
}


/** A malformed %-escape in the path is a bad request, not a 500. */
function decoded(part: string): string | null {
  try { return decodeURIComponent(part); } catch { return null; }
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = decoded((await params).id);
  if (id === null) return NextResponse.json({ error: "invalid_request", message: "Unknown Situation." }, { status: 400 });
  return withRequestLocale(request, await resolveUser(request).catch(() => null), () => handleGET(request, id));
}
