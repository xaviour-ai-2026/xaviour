/**
 * One voice turn: audio → transcript → intent → the EXISTING Moment system.
 *
 * The whole point of this file is how little it does. It transcribes, asks the
 * existing classifier what was meant, and then calls the same
 * `buildTomorrowMoment` the M2 REST path calls. There is no voice-specific
 * mail logic, no voice-specific action vocabulary, and no second Moment
 * builder — voice is an input, not a subsystem.
 *
 * The audio is a parameter and nothing else: it is never written to disk, and
 * the transcript is returned to the caller for display but never persisted.
 */
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountContext } from "../google/accountContext";
import { buildTomorrowMoment, type MomentDTO, type NarrativeSegmentDTO } from "../mobile/moments";
import { getVoiceTranscriber, TranscriptionError } from "./VoiceTranscriber";
import { voiceIntent, type VoiceIntent } from "./intent";
import type { VoiceContext } from "./context";
import { classifyDayQuestion, answerDayQuestion } from "./dayAnswers";
import { getSnapshot } from "../pipeline/store";
import { fetchTodayEvents } from "../google/calendar";
import * as askXaviour from "../ask/ask";
import { currentAllowance, recordUsage, voiceSpendPaused, type Allowance } from "./usage";
import { classifyTurn } from "./turnClass";
import { tr } from "../i18n/context";

const text = (value: string): NarrativeSegmentDTO => ({ kind: "text", value });
const em = (value: string): NarrativeSegmentDTO => ({ kind: "emphasis", value });

/** Which route answered the turn. Reported so latency can be attributed per path. */
export type VoicePath = "noise" | "conversational" | "ambiguous" | "snapshot" | "ask" | "moment" | "refused";

/** Server-side timings for one turn, milliseconds, content-free. */
export interface VoiceTimings {
  transcriptionMs: number;
  routingMs: number;
  answerMs: number;
  totalMs: number;
  path: VoicePath;
}

export interface VoiceTurnResult {
  /** What was heard. Shown briefly, then replaced by the narrative. Not stored. */
  heard: string;
  intent: VoiceIntent | "noise" | "conversational" | "ambiguous";
  timings: VoiceTimings;
  /** What the voice surface says. Always present. */
  narrative: NarrativeSegmentDTO[];
  /** The situation to hand to Now, when the turn produced one. */
  moment: MomentDTO | null;
  allowance: Allowance;
}

export class VoiceRefused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "VoiceRefused";
    this.status = status;
    this.code = code;
  }
}

export async function interpretVoiceTurn(
  user: AuthenticatedUser,
  ctx: GoogleAccountContext,
  audio: Uint8Array,
  mimeType: string,
  context: VoiceContext = {},
): Promise<VoiceTurnResult> {
  // 1 · Allowance BEFORE spending money. A rolling weekly ceiling, not a plan.
  const before = await currentAllowance(user);
  if (before.exceeded) {
    throw new VoiceRefused(429, "allowance_exceeded", tr().voice.interpret.allowanceExceeded);
  }
  // Also before spending: the two daily model limits (usage.ts).
  if (await voiceSpendPaused(user)) throw new VoiceRefused(429, "spend_paused", tr().common.errors.voicePaused);

  // 2 · Transcribe. Errors are surfaced as themselves — a failed transcription
  //     never falls back to a canned answer.
  const t0 = Date.now();
  let transcript;
  try {
    transcript = await getVoiceTranscriber().transcribe(audio, mimeType);
  } catch (err) {
    if (err instanceof TranscriptionError) {
      const status = err.kind === "no_credentials" ? 503 : err.kind === "too_large" ? 413 : err.kind === "empty" ? 422 : 502;
      throw new VoiceRefused(status, err.kind, err.message);
    }
    throw err;
  }

  // 3 · Meter what was actually spent, then forget the audio. Duration, user,
  //     timestamp, model — never a word of what was said.
  await recordUsage(user, {
    durationSeconds: transcript.durationSeconds,
    model: transcript.model,
  });
  const allowance = await currentAllowance(user);

  const transcriptionMs = Date.now() - t0;
  const heard = transcript.text;

  // 4 · Route. Deterministic classification only — no model call decides where a turn goes.
  //     Each answer path reports its own timing so latency is attributed, not guessed at.
  const tRoute = Date.now();
  const timed = (path: VoicePath, tAnswer: number): VoiceTimings => {
    const timings = { transcriptionMs, routingMs: tAnswer - tRoute, answerMs: Date.now() - tAnswer, totalMs: Date.now() - t0, path };
    // Content-free: durations and the path, never a word of what was said.
    console.info(`[voice/interpret] path=${path} transcription=${timings.transcriptionMs}ms routing=${timings.routingMs}ms answer=${timings.answerMs}ms total=${timings.totalMs}ms`);
    return timings;
  };

  // 4a · Turn classification. Only a `request` goes on to the snapshot, the Moment builder or
  //      Ask; noise / conversational / ambiguous turns are answered in one line and never touch
  //      the mailbox. Cheapest path, checked first.
  const turn = classifyTurn(heard);
  if (turn.kind !== "request") {
    const tAnswer = Date.now();
    return { heard, intent: turn.kind, narrative: [em(turn.reply ?? "")], moment: null, allowance, timings: timed(turn.kind, tAnswer) };
  }

  const intent = voiceIntent(heard);

  // 4b · Everyday questions are answered from the account's own snapshot (Today, Waiting, Review,
  //      Tidy, Live Now, Calendar) — the same data the Orbit shows. Deterministic, no model call.
  const day = classifyDayQuestion(heard);
  if (day) {
    const tAnswer = Date.now();
    // One snapshot read (cached server-side) and, only for tomorrow, one calendar read — in parallel.
    const [snapshot, tomorrowEvents] = await Promise.all([
      getSnapshot(user, ctx),
      day === "tomorrow" ? fetchTodayEvents(ctx, 1).catch(() => []) : Promise.resolve(undefined),
    ]);
    return { heard, intent: "brief", narrative: answerDayQuestion(day, { snapshot, tomorrowEvents }), moment: null, allowance, timings: timed("snapshot", tAnswer) };
  }

  // 4c · Drafting / holding keep the Moment path (it prepares the proposal, never sends).
  if (intent === "unclear") {
    const tAnswer = Date.now();
    // 4d · Everything else — a person, a thread, a topic, a follow-up — is the Ask pipeline the
    //      web uses, over the same context. Only when Ask has nothing is the answer a refusal.
    const asked = await askXaviour.ask(user, ctx, heard, "voice").catch(() => null);
    const prose = [asked?.response.lead, asked?.response.prose].filter((v): v is string => typeof v === "string" && v.trim() !== "");
    if (asked && prose.length > 0 && asked.response.grounding !== "unknown") {
      return { heard, intent: "brief", narrative: prose.map((v, i) => (i === 0 ? em(v) : text(v))), moment: null, allowance, timings: timed("ask", tAnswer) };
    }
    return {
      heard,
      intent,
      narrative: [text(tr().voice.interpret.notFound), em(tr().voice.interpret.notFoundTry), text(tr().voice.interpret.notFoundName)],
      moment: null,
      allowance,
      timings: timed("refused", tAnswer),
    };
  }
  const tAnswer = Date.now();

  // "hold" needs the situation described, not a draft prepared for it.
  // The situation the user was looking at is preferred when it still needs a reply;
  // otherwise the Moment falls back to the usual pick. Never widens visibility.
  const moment = await buildTomorrowMoment(user, ctx, Date.now(), {
    prepareDraft: intent !== "hold",
    focusMessageId: context.focusMessageId,
  });

  if (!moment) {
    return {
      heard,
      intent,
      narrative: [text(tr().voice.interpret.nothingNow), em(tr().voice.interpret.underControl)],
      moment: null,
      allowance,
      timings: timed("moment", tAnswer),
    };
  }

  // The Moment carries its own sentence; voice only reframes the opening so the
  // answer sounds like a reply to what was actually asked.
  return { heard, intent, narrative: reframe(intent, moment), moment, allowance, timings: timed("moment", tAnswer) };
}

/**
 * The spoken answer. It is the Moment's own narrative with, at most, a leading
 * clause acknowledging the question — never a second, differently-reasoned
 * account of the same situation.
 */
function reframe(intent: VoiceIntent, moment: MomentDTO): NarrativeSegmentDTO[] {
  switch (intent) {
    case "draft":
      return [text(tr().voice.interpret.drafted), ...moment.narrative];
    case "hold": {
      // Asking to wait is a decision, not a question: answer with the OUTCOME
      // the wait action already describes, rather than re-offering the choice.
      const wait = moment.proposedActions.find((a) => a.type === "HOLD");
      return wait?.outcomeNarrative.length ? wait.outcomeNarrative : moment.narrative;
    }
    default:
      return moment.narrative;
  }
}
