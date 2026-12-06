/**
 * What the phone was showing when the user spoke. The iOS client sends a short
 * `context` form field like `screen=today;situation=d-<messageId>` beside the audio.
 *
 * Parsed strictly (known keys, safe charset, bounded length) and used for one
 * thing only: preferring the situation the user was looking at when the Moment
 * is built. It never widens what the user can see — the message id must be in
 * the authenticated account's own recent mail or it is simply ignored — and it
 * never triggers an action: proposals still go through confirm → execute.
 */
export interface VoiceContext {
  screen?: string;
  /** The Gmail message id behind a `d-<id>` Today card, when one was in focus. */
  focusMessageId?: string;
  situationId?: string;
  signal?: string;
}

const MAX_LEN = 240;
const SAFE = /^[A-Za-z0-9_.:-]{1,80}$/;
const KEYS = new Set(["screen", "situation", "signal", "review", "draft"]);

export function parseVoiceContext(raw: unknown): VoiceContext {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_LEN) return {};
  const out: VoiceContext = {};
  for (const pair of raw.split(";")) {
    const i = pair.indexOf("=");
    if (i <= 0) continue;
    const key = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    if (!KEYS.has(key) || !SAFE.test(value)) continue;
    if (key === "screen") out.screen = value.toLowerCase();
    else if (key === "signal") out.signal = value;
    else if (key === "situation") {
      out.situationId = value;
      if (value.startsWith("d-") && value.length > 2) out.focusMessageId = value.slice(2);
    }
  }
  return out;
}
