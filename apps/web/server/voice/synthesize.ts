/**
 * VoiceSynthesizer — text in, spoken audio out. The mirror of VoiceTranscriber.
 *
 * Two hosted providers behind ONE seam, selected server-side only:
 *   openai  gpt-4o-mini-tts, voice "ash"      — the production default
 *   fish    Fish Audio S2.1 (s2.1-pro-free)   — evaluation only, never chosen by a client
 * `XAVIOUR_VOICE_TTS_PROVIDER` picks the default; the A/B flag (speak route) may override per
 * request for evaluation. Credentials come from the secret provider (`openai_api_key`,
 * `fish_api_key`), never from the client, never in logs or responses.
 *
 * Streaming: `synthesizeSpeechStream` returns the provider's body as it arrives, so a caller can
 * play (or pass through) the first bytes before the last are generated. `synthesizeSpeech`
 * buffers the same stream for the existing whole-file contract. Nothing is written to disk.
 */
import { getSecretProvider } from "../secrets";

export type TtsProvider = "openai" | "fish";

const DEFAULT_TTS_MODEL = process.env.XAVIOUR_VOICE_TTS_MODEL ?? "gpt-4o-mini-tts";
/** "ash" — the most natural, professional register of the current voices. */
const DEFAULT_TTS_VOICE = process.env.XAVIOUR_VOICE_TTS_VOICE ?? "ash";
const FISH_MODEL = process.env.XAVIOUR_FISH_TTS_MODEL ?? "s2.1-pro-free";
/** Optional Fish voice (reference id). Unset = the model's default voice. */
const FISH_VOICE = process.env.XAVIOUR_FISH_TTS_VOICE?.trim() || null;

/** A spoken answer is a sentence or three, never a document. */
export const MAX_TTS_CHARS = 600;

export function defaultTtsProvider(): TtsProvider {
  return process.env.XAVIOUR_VOICE_TTS_PROVIDER === "fish" ? "fish" : "openai";
}

export class SynthesisError extends Error {
  readonly kind: "no_credentials" | "upstream" | "too_long" | "empty";
  constructor(kind: SynthesisError["kind"], message: string) {
    super(message);
    this.name = "SynthesisError";
    this.kind = kind;
  }
}

export interface Synthesis {
  audio: Uint8Array;
  mimeType: string;
  model: string;
  provider: TtsProvider;
  /** Billing/allowance input, estimated from speech rate — no content kept. */
  estimatedDurationSeconds: number;
}

export interface SynthesisStream {
  /** Audio bytes as the provider produces them. */
  stream: ReadableStream<Uint8Array>;
  mimeType: string;
  model: string;
  provider: TtsProvider;
  estimatedDurationSeconds: number;
  /** Milliseconds from request start to response headers (request latency). */
  requestMs: number;
}

/** Validates, fetches the credential and opens the provider request. Body is not read here. */
export async function synthesizeSpeechStream(text: string, provider: TtsProvider = defaultTtsProvider()): Promise<SynthesisStream> {
  const trimmed = text.trim();
  if (!trimmed) throw new SynthesisError("empty", "There is nothing to say.");
  if (trimmed.length > MAX_TTS_CHARS) throw new SynthesisError("too_long", "That answer is too long to speak.");

  const key = await getSecretProvider().get(provider === "fish" ? "fish_api_key" : "openai_api_key");
  if (!key) {
    throw new SynthesisError("no_credentials", `No ${provider === "fish" ? "Fish Audio" : "OpenAI"} credential is configured.`);
  }

  const started = Date.now();
  let res: Response;
  try {
    res = provider === "fish" ? await fishRequest(key, trimmed) : await openaiRequest(key, trimmed);
  } catch (err) {
    throw new SynthesisError("upstream", err instanceof Error ? err.message : "Speech synthesis failed.");
  }
  if (!res.ok || !res.body) {
    throw new SynthesisError("upstream", `Speech synthesis failed (${res.status}).`);
  }
  // ~15 characters per second of calm speech: close enough for metering.
  const estimatedDurationSeconds = Math.max(1, Math.round(trimmed.length / 15));
  return {
    stream: res.body,
    mimeType: "audio/mpeg",
    model: provider === "fish" ? FISH_MODEL : DEFAULT_TTS_MODEL,
    provider,
    estimatedDurationSeconds,
    requestMs: Date.now() - started,
  };
}

/** The whole-file contract: the stream, buffered. */
export async function synthesizeSpeech(text: string, provider: TtsProvider = defaultTtsProvider()): Promise<Synthesis> {
  const s = await synthesizeSpeechStream(text, provider);
  const chunks: Uint8Array[] = [];
  const reader = s.stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  const audio = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let offset = 0;
  for (const c of chunks) { audio.set(c, offset); offset += c.byteLength; }
  return { audio, mimeType: s.mimeType, model: s.model, provider: s.provider, estimatedDurationSeconds: s.estimatedDurationSeconds };
}

function openaiRequest(key: string, input: string): Promise<Response> {
  return fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: DEFAULT_TTS_MODEL,
      voice: DEFAULT_TTS_VOICE,
      input,
      response_format: "mp3",
      // Delivery guidance only — never user content.
      instructions:
        "Speak as a calm, capable assistant reporting to its principal: warm, unhurried, quietly confident. No exclamation energy.",
    }),
  });
}

/** Fish Audio REST: the `model` header selects the model; the body is chunked as it is generated. */
function fishRequest(key: string, text: string): Promise<Response> {
  return fetch("https://api.fish.audio/v1/tts", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", model: FISH_MODEL },
    body: JSON.stringify({
      text,
      format: "mp3",
      mp3_bitrate: 128,
      latency: "balanced",
      // Calm, even delivery to match the OpenAI instruction above.
      temperature: 0.5,
      ...(FISH_VOICE ? { reference_id: FISH_VOICE } : {}),
    }),
  });
}
