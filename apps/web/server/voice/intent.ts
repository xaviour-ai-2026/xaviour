/**
 * What the user asked for, as one of the few things Xaviour can actually do.
 *
 * This is NOT a second reasoning system. The heavy lifting is `classifyIntent`
 * from server/ask/resolve.ts — the same deterministic classifier the web
 * client's Ask surface routes on. This file only collapses that richer
 * taxonomy onto the three operations the Moment architecture supports today,
 * so a spoken request can never resolve to a capability the backend lacks.
 *
 * The one thing added here is `hold`: "give them until tomorrow" is a
 * Moment-level concept (the wait action on the current situation) that the
 * chat classifier has no notion of, because chat has no Moments.
 */
import { classifyIntent } from "../ask/resolve";
import { fold } from "./normalize";

export type VoiceIntent =
  /** "what matters tomorrow?" — reconcile and show the situation. */
  | "brief"
  /** "draft a follow-up" — prepare the reply, stop before sending. */
  | "draft"
  /** "give them until tomorrow" — wait, and stay quiet. */
  | "hold"
  /** Heard clearly, but not something Xaviour does. Never guessed at. */
  | "unclear";

/**
 * How people ASK for the brief out loud. The shared chat classifier catches
 * "what's important" and "what did I miss", but not "what matters tomorrow" —
 * the single most natural spoken phrasing. Handled here rather than by editing
 * the web's regexes, which serve a different surface and should not shift
 * under it.
 */
const BRIEF_RE =
  /\b(what (did i miss|have i missed|matters|needs|should i know|is (there|on)|do i (need|have)|do we have)|anything (i should|important|urgent|waiting)|catch me up|brief me|my (day|morning|week)|how does (tomorrow|today) look|what(’|')?s (my|the) (day|schedule)|before (tomorrow|the end of)|what( is|(’|')?s)? (important|happening|coming( up)?|going on)|tell me about (tomorrow|today|my day))\b/i;

/**
 * Deliberately narrow: "leave/give/wait" phrasings that mean *do nothing yet*.
 * Kept here for the same reason as BRIEF_RE.
 */
const HOLD_RE =
  /\b(give (them|him|her|it|me) (until|till|another|more)|leave (it|them|that|this)( with me| for now| alone)?|hold (off|it|that|on)|wait (until|till|for|a)|not (yet|now)|later|remind me (tomorrow|later)|keep waiting|no rush|park (it|that))\b/i;

/**
 * Spoken draft phrasings the chat classifier misses ("make a draft", "get a
 * draft ready", "do a follow-up"). Deliberately anchored on draft/follow-up
 * nouns so nothing here can ever read as "send".
 */
const DRAFT_RE =
  /\b((make|write|prepare|get|do|create|start) (me )?(a |the )?(draft|follow[- ]?up|reply|response)|draft (a|the|it|one|something|that))\b/i;

/**
 * Spanish twins of the three patterns, tested against the folded transcript (lowercase, no
 * accents — see normalize.ts). The shared chat classifier is English-only, so "respóndeles"
 * (its "reply to them") is covered here too.
 */
const HOLD_ES =
  /\b(da(le|les|me) (hasta|otro|otra|mas)|dejalo( conmigo| para (luego|despues|mas tarde)| asi| por ahora)?|dejamelo|deja (eso|esto)|espera (hasta|a que|un)|recuerdamelo|recuerdame (manana|luego|mas tarde)|sigue esperando|sin prisa|no hay prisa|aparcalo)\b/i;
/** "todavía no" / "luego" also occur inside questions ("¿quién todavía no me ha respondido?"): hold only as the whole reply. */
const HOLD_ES_ALONE = /^(todavia no|aun no|ahora no|mas tarde|luego|despues)( por favor)?[.!]*$/;
const BRIEF_ES =
  /\b(que (me he perdido|me perdi|importa|necesita|deberia saber|tengo|tenemos)|algo (que deba|importante|urgente|pendiente)|ponme al dia|resumeme|mi (dia|manana|semana)|como (se ve|pinta) (manana|hoy)|cual es (mi|la) (agenda|dia)|que (es importante|pasa|esta pasando|viene)|cuentame (de|sobre) (manana|hoy|mi dia))\b/i;
const DRAFT_ES =
  /\b((haz|hazme|escribe|escribeme|prepara|preparame|redacta|redactame|crea) (un |el |una |la )?(borrador|seguimiento|respuesta|contestacion)|redacta(lo|la)?|responde(le|les)?|contesta(le|les)?)\b/i;

export function voiceIntent(text: string): VoiceIntent {
  const t = text.trim();
  if (!t) return "unclear";
  const f = fold(t);

  // Waiting is checked first: "leave it with me" also trips the chat
  // classifier's `action` branch, which would otherwise swallow it.
  if (HOLD_RE.test(t) || HOLD_ES.test(f) || HOLD_ES_ALONE.test(f)) return "hold";

  if (BRIEF_RE.test(t) || BRIEF_ES.test(f)) return "brief";

  if (DRAFT_RE.test(t) || DRAFT_ES.test(f)) return "draft";

  const { intent } = classifyIntent(t, false);
  switch (intent) {
    case "draft":
    case "revise":
      return "draft";
    case "missed":
    case "review":
    case "waiting":
    case "unanswered":
    case "owed_by_me":
    case "state":
    case "more":
      return "brief";
    default:
      // find/topic/recall/history/last_contact/detail/action/unknown all
      // describe capabilities this milestone does not expose by voice.
      // Saying so is better than answering a different question.
      return "unclear";
  }
}
