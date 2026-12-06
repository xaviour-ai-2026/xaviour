/**
 * POST /api/v1/mobile/compose/send — the user's FINAL confirmation of a reviewed email:
 * {idempotencyKey, to:[address], subject, body, confirmedHash, replyTo?, situationId?}.
 * The server recomputes the content hash and refuses a mismatch, then sends through the typed action engine
 * (real Gmail draft → SEND_EMAIL behind the engine's explicit confirmation). 200 = receipt; 202 = outcome unknown
 * (nothing is retried); 409 = refused (stale_content, sends_disabled, already_sent, key_reused, refused, …).
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import * as store from "@/server/pipeline/store";
import { idKeyFor } from "@/server/mobile/situationsService";
import { MobileActionError } from "@/server/mobile/situationActions";
import { mobileSendsEnabled, sendMobile, sendRequestOf } from "@/server/mobile/compose";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";
import { withRequestLocale } from "@/server/i18n/context";

async function handlePOST(request: Request) {
  const denied = rejectCrossOrigin(request);
  if (denied) return denied;
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });
  let raw: unknown;
  try { raw = await request.json(); } catch { return NextResponse.json({ error: "invalid_request", message: "Body must be JSON." }, { status: 400 }); }
  const r = sendRequestOf(raw);
  if (!r) return NextResponse.json({ error: "invalid_request", message: "The reviewed email, its recipients and your confirmation are required." }, { status: 400 });
  try {
    const ctx = await resolveDefaultAccountContext(user);
    const idKey = await idKeyFor(user);
    const out = await sendMobile({ user, ctx, idKey, snapshot: () => store.getSnapshotNonBlocking(user, ctx), sendsEnabled: mobileSendsEnabled() }, r);
    const { status, ...body } = out;
    return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof MobileActionError) return NextResponse.json({ error: err.code, message: err.message }, { status: err.status });
    logInternalError("api/v1/mobile/compose/send", err);
    return NextResponse.json(internalErrorBody(), { status: 500 });
  }
}

export async function POST(request: Request) {
  return withRequestLocale(request, await resolveUser(request).catch(() => null), () => handlePOST(request));
}
