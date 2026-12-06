/**
 * POST /api/v1/mobile/compose — the phone's composer: {instruction, recipients:[{name|address}], situationId?}
 * → {to:[{name,address}], subject, body, source, replyTo, situationId, contentHash}. Shapes text and resolves
 * people server-side; stores and sends nothing. The phone shows the result for review; sending is a separate,
 * confirmed call (compose/send). Same-origin guard, session identity, same error shape as Situation actions.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import * as store from "@/server/pipeline/store";
import { idKeyFor } from "@/server/mobile/situationsService";
import { MobileActionError } from "@/server/mobile/situationActions";
import { composeMobile, composeRequestOf, mobileSendsEnabled } from "@/server/mobile/compose";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";
import { withRequestLocale } from "@/server/i18n/context";

async function handlePOST(request: Request) {
  const denied = rejectCrossOrigin(request);
  if (denied) return denied;
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });
  let raw: unknown;
  try { raw = await request.json(); } catch { return NextResponse.json({ error: "invalid_request", message: "Body must be JSON." }, { status: 400 }); }
  const r = composeRequestOf(raw);
  if (!r) return NextResponse.json({ error: "invalid_request", message: "Say what you want to write, and to whom." }, { status: 400 });
  try {
    const ctx = await resolveDefaultAccountContext(user);
    const idKey = await idKeyFor(user);
    const out = await composeMobile({ user, ctx, idKey, snapshot: () => store.getSnapshotNonBlocking(user, ctx), sendsEnabled: mobileSendsEnabled() }, r);
    return NextResponse.json({ ...out, sendsEnabled: mobileSendsEnabled() }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof MobileActionError) return NextResponse.json({ error: err.code, message: err.message }, { status: err.status });
    logInternalError("api/v1/mobile/compose", err);
    return NextResponse.json(internalErrorBody(), { status: 500 });
  }
}

export async function POST(request: Request) {
  return withRequestLocale(request, await resolveUser(request).catch(() => null), () => handlePOST(request));
}
