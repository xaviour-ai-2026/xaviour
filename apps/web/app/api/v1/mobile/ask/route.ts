/**
 * POST /api/v1/mobile/ask — Orbit's Ask bar: {question, situationId?} → {lead, answer}.
 *
 * Read-only. When the phone names the Situation on screen, the server maps that opaque id to the
 * Ask object it already knows (a Today decision or a Waiting item) and opens it as context first,
 * so "what did I promise her?" is answered about the right thread. The answer text is returned;
 * Ask's proposed actions are NOT exposed here — every change goes through the Situation actions.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import * as askXaviour from "@/server/ask/ask";
import * as store from "@/server/pipeline/store";
import { rawIdOf, SITUATION_ID } from "@/server/mobile/situations";
import { idKeyFor } from "@/server/mobile/situationsService";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";
import { withRequestLocale } from "@/server/i18n/context";

async function handlePOST(request: Request) {
  const denied = rejectCrossOrigin(request);
  if (denied) return denied;
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });
  let body: { question?: unknown; situationId?: unknown };
  try {
    body = (await request.json()) as typeof body;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("shape");
  } catch { return NextResponse.json({ error: "invalid_request", message: "Body must be JSON." }, { status: 400 }); }
  const question = typeof body.question === "string" ? body.question.trim() : "";
  if (!question || question.length > 500) return NextResponse.json({ error: "invalid_request", message: "Ask a question of up to 500 characters." }, { status: 400 });
  const situationId = typeof body.situationId === "string" && SITUATION_ID.test(body.situationId) ? body.situationId : null;
  const ctx = await resolveDefaultAccountContext(user);
  if (!ctx) return NextResponse.json({ error: "reconnect_required", message: "Reconnect your Google account first." }, { status: 409 });
  try {
    const conversation = `mobile-${user.userId}`.slice(0, 120);
    // The opaque id maps back to the store id server-side; only Today decisions and Waiting items are Ask objects.
    const kind = situationId?.startsWith("t:") ? "decision" : situationId?.startsWith("w:") ? "waiting" : null;
    const raw = kind && situationId ? rawIdOf(await store.getSnapshotNonBlocking(user, ctx), await idKeyFor(user), situationId) : null;
    // Opened before each question: Ask sessions expire and a question can move the focus, so a
    // remembered "already open" could answer about the wrong thread. Correct context over cost.
    if (kind && raw) await askXaviour.openObject(user, ctx, conversation, kind, raw).catch(() => undefined); // context only; its own answer is not shown
    const exchange = await askXaviour.ask(user, ctx, question, conversation);
    return NextResponse.json({ lead: exchange.response.lead ?? null, answer: exchange.response.prose }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    logInternalError("api/v1/mobile/ask", err);
    return NextResponse.json(internalErrorBody(), { status: 500 });
  }
}

export async function POST(request: Request) {
  return withRequestLocale(request, await resolveUser(request).catch(() => null), () => handlePOST(request));
}
