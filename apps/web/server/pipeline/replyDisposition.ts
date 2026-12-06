/**
 * REPLY DISPOSITION — should this communication get a reply at all?
 * Runs BEFORE any draft is offered; deterministic and generic (no sender or
 * company branches). Four outcomes:
 *   reply_needed     → Draft is offered (generation stays on-demand + cached)
 *   waiting          → the counterpart owns the next action; no model call,
 *                      the commitment is watched in Waiting
 *   no_reply_needed  → nothing outstanding; no Draft tab, no model call
 *   uncertain        → nothing proactive; "Write a reply" is an explicit choice
 * Evidence: the latest inbound text, the thread (did I already answer?), my
 * reply history with this sender (supporting only, conservative), commitments
 * / Waiting, and reconciliation. Timing for `waiting` is read from the text
 * when it is there; otherwise its ABSENCE is reported — never invented.
 */
import type { NormalizedMessage } from "../types";
import { tr } from "../i18n/context";

export type ReplyDisposition = "reply_needed" | "waiting" | "no_reply_needed" | "uncertain";

export interface DispositionResult {
  disposition: ReplyDisposition;
  /** Plain-language reasons, strongest first (shown in the card / Focus). */
  why: string[];
  /** For `waiting`: what they said they'd do, and the window if they named one. */
  commitment?: { what: string; windowLabel?: string; dueAt?: string; timingEvidence: boolean };
  /** Evidence scores — kept for the validation report. */
  score: { reply: number; waiting: number; closed: number };
  /** Historical reply rate with this sender (0–1) when ≥3 prior inbound exist; else undefined. */
  historicalReplyRate?: number;
}

const QUESTION_RE = /\?(\s|$)/;
const ASK_RE = /\b(could you|can you|would you|will you|please (send|confirm|let me know|advise|reply|respond|provide|share|review)|let me know|let us know|do you|did you|are you (free|available|happy|able)|which (one|option|day|time)|what (works|time|day|do you)|when (works|would|could|suits)|confirm (that|if|whether|your)|rsvp|your (thoughts|preference|availability)|if that works|works for you|suit you|suits you)\b/i;
const CHOICE_RE = /\b(or|alternatively|otherwise|either)\b[^.?!]{0,80}\b(works|suit|prefer|best|option|slot|time|day|week)\b|\b(works for you\??|which works|what works|let me know what works)/i;
/** Counterpart commits to a future action THEY own. */
const COMMIT_RE = /\b(will (be in (touch|contact)|contact|reach out|get back|revert|send|ship|arrive|follow up|let you know|update you|come back|call|arrange|process|review|look into|escalate|forward|pass (this|it) on)|i(’|')?ll (send|reschedule|book|arrange|get back|follow up|let you know|come back|check|look into|update|forward|pass|sort|have|organise|organize)|we(’|')?ll (send|get back|follow up|let you know|come back|be in touch|contact|arrange|review|process|ship|update)|has been (processed|escalated|forwarded|passed on|raised|scheduled|ordered|dispatched)|have (made .{0,40} aware|escalated|forwarded|passed (this|it) on|raised)|you(’|')?ll receive|you will receive|should arrive|expect to hear|awaiting (a )?response from)\b/i;
/** Closure / acknowledgement with nothing outstanding. */
const CLOSE_RE = /\b(thank(s| you)( so much| again| a lot)?[.!]?\s*$|no (further )?action (is )?(needed|required)|nothing (further|else) (is )?(needed|required)|all (sorted|done|set)|that(’|')?s (perfect|great|all)|noted(,| with thanks)|confirmed[.!]?\s*$|done[.!]?\s*$|see you (then|on|at)|have a (great|lovely|good) (day|weekend|week)|you(’|')?re (all )?set|has been (cancelled|canceled|completed|resolved|closed) as requested|is confirmed for)\b/i;
/** Courtesy asks that do not need an answer from me (surveys, ratings, "let me know if you need anything"). */
const COURTESY_RE = /\b(rate (the|your|our|my) (support|service|experience)|(complete|fill (in|out)) (the|a|our) survey|survey (you|will)|feedback (form|survey)|(please )?let (me|us) know if (you|there(’|')?s anything|you need anything|anything else)|(please )?let (me|us) know (if )?(you need|should you need) (anything|something) (else|further|more)|if you (have|need) any(thing| questions| further)|don(’|')?t hesitate|reach out if|happy to help if)\b/gi;
const CANNED_RE = /\b(unable to (manually )?(reset|work around|override)|you(’|')?ll need to wait|consider (purchasing|upgrading)|best practices|learn (more|about)|our (support )?team is unable)\b/i;
/** Time windows the counterpart names for their action. */
const WINDOW_RE = /\b(within (\d+|a|one|two|three|few) ?(–|-|to)? ?(\d+)? ?(hours?|days?|weeks?|working days|business days)|in (\d+|a|one|two|three|few) (hours?|days?|weeks?)|(by|before|on) (monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|end of (the )?(day|week)|eod|eow|next week|[A-Z][a-z]+ \d{1,2})|tomorrow|later today|this (afternoon|evening|week)|next week|shortly|asap|as soon as possible)\b/i;

const dayMs = 864e5;
function dueFrom(window: string, from: string): string | undefined {
  const w = window.toLowerCase(); const base = Date.parse(from);
  const m = w.match(/within (\d+|a|one|two|three|few)\s*(?:[–-]|to)?\s*(\d+)?\s*(hour|day|week|working day|business day)/);
  if (m) { const hi = Number(m[2] ?? ({ a: 1, one: 1, two: 2, three: 3, few: 3 } as Record<string, number>)[m[1]!] ?? m[1]); const unit = /hour/.test(m[3]!) ? 36e5 : /week/.test(m[3]!) ? 7 * dayMs : dayMs; return new Date(base + hi * unit).toISOString(); }
  if (/tomorrow/.test(w)) return new Date(base + dayMs).toISOString();
  if (/later today|this (afternoon|evening)|shortly|asap|as soon as possible/.test(w)) return new Date(base + dayMs).toISOString();
  if (/next week|this week|end of (the )?week|eow/.test(w)) return new Date(base + 7 * dayMs).toISOString();
  const d = w.match(/(monday|tuesday|wednesday|thursday|friday|saturday|sunday)/);
  if (d) { const idx = ["sunday","monday","tuesday","wednesday","thursday","friday","saturday"].indexOf(d[1]!); const b = new Date(base); let delta = (idx - b.getDay() + 7) % 7; if (delta === 0) delta = 7; return new Date(base + delta * dayMs).toISOString(); }
  return undefined;
}

/** Body without quoted history/signature noise. */
export function freshText(body: string): string {
  const lines = body.split(/\r?\n/);
  const out: string[] = [];
  for (const l of lines) {
    const t = l.trim();
    if (/^(on .{6,80} wrote:|from: |sent from my |-----original message|_{8,}|>|\*\*|www\.|https?:\/\/|ph |tel|mobile|direct |dx\b|confidentiality)/i.test(t)) break;
    out.push(l);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export interface DispositionInput {
  latest: NormalizedMessage;
  /** Whole thread (any order). */
  thread: NormalizedMessage[];
  /** All inbound from this sender across the mailbox index (for reply-rate), plus whether each was answered by me. */
  history?: { inbound: number; answered: number };
  /** A Waiting item already exists for this thread (I'm owed a response). */
  alreadyWaiting?: boolean;
  /** Reconciliation: I already replied after this message. */
  repliedAfter?: boolean;
  now?: number;
}

export function replyDisposition(input: DispositionInput): DispositionResult {
  const { latest, thread } = input;
  const text = freshText(latest.bodyText);
  const lower = text.toLowerCase();
  const why: string[] = [];
  const score = { reply: 0, waiting: 0, closed: 0 };
  const w = tr().engine.disposition;

  // Hard short-circuits from thread state.
  if (latest.isSentByMe) return { disposition: "waiting", why: [w.latestIsMine], score: { reply: 0, waiting: 3, closed: 0 } };
  if (input.repliedAfter) return { disposition: "no_reply_needed", why: [w.alreadyReplied], score: { reply: 0, waiting: 0, closed: 3 } };

  const myEarlier = thread.filter((m) => m.isSentByMe && m.receivedAt < latest.receivedAt).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  const myLastAsk = myEarlier[0] ? freshText(myEarlier[0].bodyText) : "";
  const iAskedSomething = QUESTION_RE.test(myLastAsk) || ASK_RE.test(myLastAsk) || /\b(please|escalate|connect me|review|refund|cancel)\b/i.test(myLastAsk);

  // ── reply evidence ──
  // Strip courtesy asks before looking for real ones — "rate the support" / "let me know if you need anything" are not questions for me.
  const askText = text.replace(COURTESY_RE, " ");
  const qSentence = text.match(/[^.!?\n]*\?/)?.[0] ?? "";
  const realQuestion = QUESTION_RE.test(askText) && !new RegExp(COURTESY_RE.source, "i").test(qSentence);
  if (realQuestion) { score.reply += 2; why.push(w.directQuestion); }
  if (ASK_RE.test(askText)) { score.reply += 2; if (!realQuestion) why.push(w.asksForSomething); }
  if (CHOICE_RE.test(askText)) { score.reply += 2; why.push(w.offersOptions); }
  // Unresolved escalation: I asked, and what came back is a canned non-answer.
  if (iAskedSomething && CANNED_RE.test(text) && !COMMIT_RE.test(text)) { score.reply += 3; why.push(w.cannedNonAnswer); }

  // ── waiting evidence ──
  const commitMatch = text.match(COMMIT_RE);
  if (commitMatch) { score.waiting += 3; why.push(w.commits(commitMatch[0])); }
  if (/\b(has been|is now|was) (processed|escalated|raised|forwarded|scheduled|ordered|booked|dispatched)\b/i.test(text)) { score.waiting += 1; }

  // Something is still to come to me (ship/arrive/receive/contact) → a live commitment even if the admin loop closed.
  const pendingDelivery = /\b(should arrive|will arrive|you(’|')?ll receive|you will receive|once it ships|will (ship|be dispatched|be sent|be in (touch|contact)|contact you|reach out|get back to you|call you))\b/i.test(text);

  // ── closure evidence ──
  if (CLOSE_RE.test(text)) { score.closed += 2; why.push(w.closure); }
  if (/\b(is confirmed for|has been (cancelled|canceled|rescheduled|completed|resolved|closed|updated) as requested|i(’|')?ll reschedule that for you|that(’|')?s perfect)\b/i.test(text) && !realQuestion) { score.closed += 2; }
  // The thread already concluded a round-trip (they did what I asked) and ask nothing back.
  const roundTripDone = iAskedSomething && !realQuestion && !ASK_RE.test(askText) && /\b(done|confirmed|cancelled|canceled|rescheduled|processed|sorted|updated|booked|perfect)\b/i.test(lower);
  if (roundTripDone) { score.closed += 1; why.push(w.loopClosed); }

  // ── historical behaviour: supporting only (never decisive) ──
  let historicalReplyRate: number | undefined;
  if (input.history && input.history.inbound >= 3) {
    historicalReplyRate = input.history.answered / input.history.inbound;
    if (historicalReplyRate >= 0.6) { score.reply += 1; why.push(w.usuallyReply(Math.round(historicalReplyRate * 100), input.history.inbound)); }
    else if (historicalReplyRate <= 0.15) { score.closed += 1; why.push(w.rarelyReply(Math.round(historicalReplyRate * 100), input.history.inbound)); }
  }

  // ── decide, conservatively ──
  // A question/choice always wins (they are waiting on me even if they also promised something).
  let disposition: ReplyDisposition;
  if (score.reply >= 2 && (realQuestion || CHOICE_RE.test(askText) || score.reply >= 3)) disposition = "reply_needed";
  // A closed round-trip beats a routine "I'll do X" — UNLESS they still owe a future delivery
  // ("should arrive within 1–2 weeks", "you'll receive…"): that is a commitment worth watching.
  else if (score.closed >= 2 && score.reply === 0 && (score.waiting < 3 || (roundTripDone && score.closed >= score.waiting && !pendingDelivery))) disposition = "no_reply_needed";
  else if (score.waiting >= 3 && score.reply < 2) disposition = "waiting";
  else if (score.reply >= 2) disposition = "reply_needed";
  else disposition = "uncertain";

  const result: DispositionResult = { disposition, why, score, historicalReplyRate };
  if (disposition === "waiting") {
    const win = text.match(WINDOW_RE)?.[0];
    const dueAt = win ? dueFrom(win, latest.receivedAt) : undefined;
    result.commitment = { what: commitMatch?.[0] ?? w.theirNextStep, windowLabel: win, dueAt, timingEvidence: !!win };
    why.push(win ? w.namedWindow(win) : w.noTiming);
  }
  if (disposition === "uncertain" && why.length === 0) why.push(w.notEnough);
  return result;
}
