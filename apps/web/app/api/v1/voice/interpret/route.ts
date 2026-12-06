/**
 * POST /api/v1/voice/interpret — one voice turn.
 *
 * multipart/form-data with a single `audio` part. One request in, one answer
 * out: transcription, intent and Moment retrieval are internal steps, not
 * separate public endpoints, so the client cannot skip or reorder them.
 *
 * The audio is read into memory, passed to the transcriber and dropped. It is
 * never written to disk and never leaves this process except to OpenAI.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { getVault } from "@/server/vault";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import { interpretVoiceTurn, VoiceRefused } from "@/server/voice/interpret";
import { parseVoiceContext } from "@/server/voice/context";
import { MAX_AUDIO_BYTES } from "@/server/voice/VoiceTranscriber";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";
import { tr, withRequestLocale } from "@/server/i18n/context";

export const maxDuration = 90;

async function handlePOST(request: Request) {
  const denied = rejectCrossOrigin(request); // same-origin guard: refuse cross-site POSTs before any work
  if (denied) return denied;
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });

  // Voice reaches the same Gmail/Calendar context as every other surface, and
  // fails the same way when the connection is unhealthy.
  const ctx = await resolveDefaultAccountContext(user);
  if (!ctx) {
    const accounts = await (await getVault()).listAccounts(user);
    const broken = accounts.find((a) => a.reconnectRequiredAt || a.revokedAt);
    return NextResponse.json(
      {
        error: broken ? "reconnect_required" : "not_connected",
        reason: broken ? tr().common.errors.googleReconnect : tr().common.errors.googleNotConnected,
        accountLabel: broken?.email ?? null,
      },
      { status: 409 },
    );
  }

  let audio: Uint8Array;
  let mimeType = "audio/m4a";
  let context = parseVoiceContext(null);
  try {
    const form = await request.formData();
    // Where the user was on the phone (screen / situation). Strictly parsed; optional.
    context = parseVoiceContext(form.get("context"));
    const file = form.get("audio");
    if (!(file instanceof Blob)) {
      return NextResponse.json({ error: "bad_request", reason: "Expected an `audio` part." }, { status: 400 });
    }
    if (file.size > MAX_AUDIO_BYTES) {
      return NextResponse.json({ error: "too_large", reason: tr().common.errors.recordingTooLong }, { status: 413 });
    }
    if (file.type) mimeType = file.type;
    audio = new Uint8Array(await file.arrayBuffer());
  } catch {
    return NextResponse.json({ error: "bad_request", reason: "Malformed upload." }, { status: 400 });
  }

  try {
    return NextResponse.json(await interpretVoiceTurn(user, ctx, audio, mimeType, context));
  } catch (err) {
    if (err instanceof VoiceRefused) {
      return NextResponse.json({ error: err.code, reason: err.message }, { status: err.status });
    }
    const raw = err instanceof Error ? err.message : "";
    const reconnect = /reconnect|invalid_grant|401|403/i.test(raw);
    if (!reconnect) logInternalError("api/v1/voice/interpret", err);
    const reason = reconnect ? tr().common.errors.googleReauthorize : tr().common.errors.voiceFailed;
    return NextResponse.json(
      { error: reconnect ? "reconnect_required" : "voice_failed", reason },
      { status: reconnect ? 409 : 502 },
    );
  }
}

/** Runs the handler in the user's resolved language (server/i18n/context.ts): replies, moments and drafts follow it. */
export async function POST(request: Request) {
  return withRequestLocale(request, await resolveUser(request).catch(() => null), () => handlePOST(request));
}
