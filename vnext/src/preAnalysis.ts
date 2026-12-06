/**
 * Deterministic pre-analysis of a human message (Phase 2.5, ask-omission guard).
 * High recall, no model: it looks for observable features that mean a message MAY need something
 * from the user. It runs before the model and its result is kept, so that a model which omits an
 * ask (or times out) cannot make the Situation quiet by omission. Precision is the model's job;
 * this exists so that simple omission never equals "nothing is required".
 * Output is a closed list of indicator codes: content-free, safe to persist.
 */
import type { AskIndicator } from "./types.ts";

export const ASK_INDICATORS: readonly AskIndicator[] = [
  "direct_question", "user_addressed", "explicit_request", "deadline", "approval_request", "commitment_language", "previous_unresolved_ask",
];

/** Patterns are deliberately broad. A false positive costs the user one look; a false negative is a false quiet. */
// Bare verbs ("reply", "confirm") are NOT indicators on their own: "no need to reply" and "I can confirm" are common.
const REQUEST_RE = /\b(could|can|would|will|did|do|are|have) you\b|\byou('ll| will| need to| should| must)\b|\bplease\b|\bkindly\b|\b(I|we) need (you|your|a|an|the)\b|\bneed your\b|\blet (me|us) know\b|\bget back to (me|us)\b|\bsend (me|us|over)\b|\bshare\b.*\bwith (me|us)\b|\bwaiting (for|on) (you|your|the)\b|\bawaiting\b|\bstill (waiting|don'?t have|need|missing|outstanding)\b|\baction required\b|\byour (input|answer|decision|response|reply|thoughts|view|take)\b|\blooking forward to (hearing|your)\b|\bappreciate (an|a|your)\b|\bany (news|update|word|chance)\b|\bthoughts on\b|\bwhen (can|will|could) (you|we)\b/i;
const DEADLINE_RE = /\b(by|before|until|no later than) (tomorrow|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|the (call|meeting|end of|close of)|next week|\d{1,2}(st|nd|rd|th)? ?(january|february|march|april|may|june|july|august|september|october|november|december)?|\d{1,2}[:.]\d{2}|noon|eod|cob)\b|\b(deadline|due date|due by|due on|asap|urgent(ly)?|time[- ]sensitive|eod|cob)\b|\boverdue\b/i;
const APPROVAL_RE = /\b(approve|approval|sign[- ]?off|authori[sz]e|authori[sz]ation|green ?light|go[- ]ahead|ok to proceed|your (ok|okay|blessing|consent)|permission to)\b/i;
/**
 * Commitment language in the first or third person: what someone says THEY will do. "You will ..." is a request of
 * the user and lives in REQUEST_RE, so that "the other party committed to something" can never excuse it.
 */
const COMMITMENT_RE = /\b(I|we|PERSON_\d+|(?!You\b|They\b|It\b|There\b|This\b|That\b|Monday\b|Tuesday\b|Wednesday\b|Thursday\b|Friday\b)[A-Z][a-z]+)('ll| will| shall| promises? to| commits? to| am going to| are going to| is going to)\b|\b(?<![Yy]ou )will (send|share|confirm|deliver|get back|follow up|have)\b/;

export interface PreAnalysisInput {
  /**
   * The RAW body text, not the pseudonymized one (fifth review: pseudonymization replaces a participant's first
   * name wherever it occurs, so a teammate called "Will" turned "you will send" into "you PERSON_4 send" and the
   * guard missed the request). The body is read here and dropped; only indicator codes leave this function.
   */
  text: string;
  /** How the user is named: addresses, display name, first name. Used for the "addressed in a sentence" check. */
  selfNames?: string[];
  /** Whether an ask from this author to the user was still open when this message arrived. */
  priorOpenAsk: boolean;
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Which protected indicators are present. Empty means deterministic evidence allows quiet if the model agrees. */
export function candidateAsk(input: PreAnalysisInput): AskIndicator[] {
  const found = new Set<AskIndicator>();
  const { text } = input;
  const sentences = text.split(/(?<=[.?!]["'\u201d\u2019)\]]?)\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  if (sentences.some((s) => /\?["'\u201d\u2019)\]]*$/.test(s))) found.add("direct_question");
  // The user's own name inside the body, beyond a bare salutation ("Hi Sam,"): the message speaks to them in a
  // sentence, not merely opens with their name. A salutation alone would flag nearly every mail.
  const names = (input.selfNames ?? []).filter((n) => n.length > 2).map(escape);
  if (names.length) {
    const salutation = new RegExp(`^\\s*(hi|hello|hey|dear|good (morning|afternoon|evening))[ ,]+(${names.join("|")})\\b[,!.:]?`, "i");
    if (new RegExp(`\\b(${names.join("|")})\\b`, "i").test(text.replace(salutation, ""))) found.add("user_addressed");
  }
  if (REQUEST_RE.test(text)) found.add("explicit_request");
  if (DEADLINE_RE.test(text)) found.add("deadline");
  if (APPROVAL_RE.test(text)) found.add("approval_request");
  // Case-sensitive on purpose: the name form needs a capital ("Marta will present"); "I"/"we" are matched in any case below.
  if (COMMITMENT_RE.test(text) || /\b(i|we)('ll| will| shall)\b/i.test(text)) found.add("commitment_language");
  if (input.priorOpenAsk) found.add("previous_unresolved_ask");
  return ASK_INDICATORS.filter((i) => found.has(i));
}
