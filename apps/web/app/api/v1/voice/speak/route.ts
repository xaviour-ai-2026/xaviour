/**
 * POST /api/v1/voice/speak — Xaviour's voice out.
 *
 * JSON { text } in, audio/mpeg bytes out. The text is the narrative the client
 * is already showing; the server only turns it into sound. Nothing is stored:
 * not the text, not the audio. Metering records duration/model/user only, on
 * the same rolling allowance as transcription so voice has ONE budget.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { synthesizeSpeech, synthesizeSpeechStream, defaultTtsProvider, SynthesisError, MAX_TTS_CHARS, type TtsProvider } from "@/server/voice/synthesize";
import { currentAllowance, recordUsage, voiceSpendPaused } from "@/server/voice/usage";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";
import { tr, withRequestLocale } from "@/server/i18n/context";

export const maxDuration = 60;

async function handlePOST(request: Request) {
  const denied = rejectCrossOrigin(request); // same-origin guard: refuse cross-site POSTs before any work
  if (denied) return denied;
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });

  let text: string;
  let provider: TtsProvider = defaultTtsProvider();
  let stream = false;
  try {
    const body = await request.json();
    text = typeof body?.text === "string" ? body.text : "";
    // Evaluation only: a client may name the provider when the server has the A/B flag on.
    // Without the flag the field is ignored, so the provider stays a server-side decision.
    if (process.env.XAVIOUR_VOICE_TTS_AB === "1" && (body?.provider === "fish" || body?.provider === "openai")) provider = body.provider;
    stream = body?.stream === true;
  } catch {
    return NextResponse.json({ error: "bad_request", reason: "Expected JSON with `text`." }, { status: 400 });
  }
  if (!text.trim()) {
    return NextResponse.json({ error: "bad_request", reason: "Nothing to say." }, { status: 400 });
  }
  if (text.length > MAX_TTS_CHARS) {
    return NextResponse.json({ error: "too_long", reason: tr().common.errors.speechTooLong }, { status: 413 });
  }

  const allowance = await currentAllowance(user);
  if (allowance.exceeded) {
    return NextResponse.json(
      { error: "allowance_exceeded", reason: tr().common.errors.voiceAllowance },
      { status: 429 },
    );
  }
  // The two daily model limits stop voice too (usage.ts).
  if (await voiceSpendPaused(user)) return NextResponse.json({ error: "spend_paused", reason: tr().common.errors.voicePaused }, { status: 429 });

  try {
    const t0 = Date.now();
    if (stream) {
      // Streaming playback path: the provider's bytes are passed through as they arrive, so a
      // client that can play a stream hears the first words before the last are generated.
      const speech = await synthesizeSpeechStream(text, provider);
      await recordUsage(user, { durationSeconds: speech.estimatedDurationSeconds, model: speech.model });
      console.info(`[voice/speak] provider=${speech.provider} stream=1 request=${speech.requestMs}ms chars=${text.length}`);
      return new NextResponse(speech.stream, {
        status: 200,
        headers: { "Content-Type": speech.mimeType, "Cache-Control": "no-store", "X-Tts-Provider": speech.provider, "Server-Timing": `request;dur=${speech.requestMs}` },
      });
    }
    const speech = await synthesizeSpeech(text, provider);
    const ttsMs = Date.now() - t0;
    // Content-free timing: how long the voice took to generate, never what it said.
    console.info(`[voice/speak] provider=${speech.provider} tts=${ttsMs}ms chars=${text.length} bytes=${speech.audio.byteLength}`);
    await recordUsage(user, { durationSeconds: speech.estimatedDurationSeconds, model: speech.model });
    return new NextResponse(Buffer.from(speech.audio), {
      status: 200,
      headers: { "Content-Type": speech.mimeType, "Cache-Control": "no-store", "X-Tts-Provider": speech.provider, "Server-Timing": `tts;dur=${ttsMs}` },
    });
  } catch (err) {
    if (err instanceof SynthesisError) {
      const status = err.kind === "no_credentials" ? 503 : err.kind === "empty" ? 400 : 502;
      return NextResponse.json({ error: err.kind, reason: err.message }, { status });
    }
    logInternalError("api/v1/voice/speak", err);
    return NextResponse.json({ error: "speech_failed", reason: tr().common.errors.speechFailed }, { status: 502 });
  }
}

/** Runs the handler in the user's resolved language (server/i18n/context.ts): spoken-error reasons follow it. */
export async function POST(request: Request) {
  return withRequestLocale(request, await resolveUser(request).catch(() => null), () => handlePOST(request));
}
