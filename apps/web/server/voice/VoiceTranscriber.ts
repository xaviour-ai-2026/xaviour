/**
 * VoiceTranscriber — audio in, text out. That is the whole contract.
 *
 * ONE interface with ONE method, deliberately. This is not a provider registry
 * or a model router: there is a single implementation (OpenAI `gpt-transcribe`)
 * and the seam exists so a future provider is a swap, not a refactor.
 *
 * The audio never touches disk. It arrives as bytes in the request, is passed
 * to OpenAI in memory, and the buffer is dropped when the call returns. No
 * temp file, no bucket, no cache. The transcript is likewise not persisted —
 * it becomes an intent and a Moment, and those are what the system keeps.
 *
 * The model name is server-side config (`XAVIOUR_VOICE_MODEL`) so it changes
 * without an iOS release, which is the whole reason transcription lives here
 * rather than on the phone.
 */
import { getSecretProvider } from "../secrets";

/** Default transcription model. Overridable server-side, never by the client. */
const DEFAULT_MODEL = process.env.XAVIOUR_VOICE_MODEL ?? "gpt-transcribe";

/** Bounded upload: a voice turn is seconds long, not minutes. */
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;

export interface Transcript {
  text: string;
  /** Billing/allowance input. Seconds of audio, not tokens. */
  durationSeconds: number;
  model: string;
}

export class TranscriptionError extends Error {
  readonly kind: "no_credentials" | "upstream" | "too_large" | "empty";
  constructor(kind: TranscriptionError["kind"], message: string) {
    super(message);
    this.name = "TranscriptionError";
    this.kind = kind;
  }
}

export interface VoiceTranscriber {
  transcribe(audio: Uint8Array, mimeType: string): Promise<Transcript>;
}

class OpenAITranscriber implements VoiceTranscriber {
  private readonly model: string;

  // A plain field, not a TS parameter property: the node:test loader strips
  // types only and cannot desugar parameter properties.
  constructor(model: string) {
    this.model = model;
  }

  async transcribe(audio: Uint8Array, mimeType: string): Promise<Transcript> {
    if (audio.byteLength === 0) {
      throw new TranscriptionError("empty", "No audio was recorded.");
    }
    if (audio.byteLength > MAX_AUDIO_BYTES) {
      throw new TranscriptionError("too_large", "That recording is too long.");
    }

    const key = await getSecretProvider().get("openai_api_key");
    if (!key) {
      // Fail loudly. A missing credential must never degrade into a canned
      // answer that looks like Xaviour understood something.
      throw new TranscriptionError(
        "no_credentials",
        'No OpenAI credential is configured (secret "openai_api_key").',
      );
    }

    const form = new FormData();
    form.append("file", new Blob([audio as BlobPart], { type: mimeType }), "turn.m4a");
    form.append("model", this.model);
    // Plain text back: no timestamps, no logprobs, nothing to store.
    form.append("response_format", "json");

    let res: Response;
    try {
      res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: form,
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      throw new TranscriptionError(
        "upstream",
        err instanceof Error && err.name === "TimeoutError"
          ? "Transcription timed out."
          : "Could not reach the transcription service.",
      );
    }

    if (!res.ok) {
      // The upstream body can echo request content; keep only the status.
      throw new TranscriptionError("upstream", `Transcription failed (${res.status}).`);
    }

    const data = (await res.json()) as { text?: string; duration?: number };
    const text = (data.text ?? "").trim();
    if (!text) throw new TranscriptionError("empty", "Nothing was said.");

    return {
      text,
      // OpenAI returns duration for verbose formats only; fall back to a size
      // estimate so the allowance is never silently uncounted. AAC ~16 kB/s.
      durationSeconds: data.duration ?? Math.max(1, Math.round(audio.byteLength / 16_000)),
      model: this.model,
    };
  }
}

let instance: VoiceTranscriber | null = null;

/** Test seam: swap in a fake (never used outside node:test). */
export function injectTranscriberForTests(t: VoiceTranscriber | null): void {
  instance = t;
}

export function getVoiceTranscriber(): VoiceTranscriber {
  if (!instance) instance = new OpenAITranscriber(DEFAULT_MODEL);
  return instance;
}

export const configuredVoiceModel = () => DEFAULT_MODEL;
