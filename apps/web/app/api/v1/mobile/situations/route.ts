/**
 * GET /api/v1/mobile/situations — the vNext phone's one projection (xaviour.mobile.situations/1):
 * Today / Decide / Waiting / Tidy, the Live Now item, freshness and connection health.
 *
 * Read-only and non-blocking: it answers from the last good snapshot (or the cold placeholder)
 * and lets a stale snapshot refresh in the background, exactly like /api/data. Identity comes
 * only from the session (browser cookie or opaque mobile bearer); tenant isolation is the
 * pipeline's per-user state plus forced RLS underneath. No provider id crosses this boundary.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import { projectFor } from "@/server/mobile/situationsService";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";
import { timed } from "@/server/http/requestLog";
import { withRequestLocale } from "@/server/i18n/context";

async function handleGET(request: Request) {
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });
  try {
    const ctx = await resolveDefaultAccountContext(user);
    const { projection } = await projectFor(user, ctx);
    return NextResponse.json(projection, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    logInternalError("api/v1/mobile/situations", err); // never echoed to the client
    return NextResponse.json(internalErrorBody(), { status: 500 });
  }
}

/** Runs in the user's resolved language: section names, outcomes and actions follow it. */
export async function GET(request: Request) {
  return timed("api/v1/mobile/situations", request, async () => withRequestLocale(request, await resolveUser(request).catch(() => null), () => handleGET(request)));
}
