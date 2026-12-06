/**
 * Turn classification — the stage before any mailbox or context retrieval.
 *
 * Every transcript is first sorted into one of four kinds, so that only a `request` ever reaches
 * the snapshot, the Moment builder or Ask:
 *   request        — something Xaviour can act on or answer from the account
 *   conversational — social or meta talk (greetings, thanks, "what can you do", "how are you")
 *   ambiguous      — a fragment with content but no discernible ask ("Nordwind?", "the deck")
 *   noise          — nothing content-bearing: mic tests, fillers, empty transcripts
 *
 * Why: Ask will try to ground anything it is given. "Hey, testing, testing" reached it once and
 * came back as an unrelated mailbox topic. This is deterministic and cheap (no model, no I/O) and
 * works from the SHAPE of the utterance — content words, question structure, verbs — not from a
 * list of magic phrases. The day-question and intent regexes stay the fast path for requests.
 */
import { classifyDayQuestion } from "./dayAnswers";
import { tr } from "../i18n/context";
import { fold } from "./normalize";

export type TurnKind = "request" | "conversational" | "ambiguous" | "noise";

export interface TurnClass {
  kind: TurnKind;
  /** For conversational / ambiguous / noise: the one-line reply. Never a mailbox answer. */
  reply?: string;
}

/** Words that carry no request on their own; stripped before the content count. */
const FUNCTION_WORDS = new Set([
  "uh", "um", "umm", "hmm", "hm", "mm", "er", "ah", "oh", "eh", "so", "well", "like", "okay", "ok", "alright",
  "right", "yeah", "yes", "yep", "no", "nope", "please", "just", "actually", "basically", "then", "now",
  "there", "here", "xaviour", "xavier", "savior", "hey", "hi", "hello", "hiya", "yo", "good", "morning",
  "afternoon", "evening", "thanks", "thank", "you", "cheers", "great", "perfect", "nice", "cool", "fine",
  "brilliant", "lovely", "awesome", "the", "a", "an", "it", "its", "this", "that", "is", "are", "am",
  "was", "be", "to", "of", "and", "or", "in", "on", "at", "me", "my", "i", "we", "can", "do", "does",
  "did", "one", "two", "three", "1", "2", "3", "test", "testing", "tests", "tested", "mic", "microphone",
  "check", "checking", "sound", "working", "work", "works", "again", "anyone", "anybody", "up", "thing",
  "hear", "about", "for", "with", "from", "by", "some", "any", "something", "anything", "what", "whats",
  "how", "who", "when", "where", "why", "which", "today", "tonight", "bye", "goodbye", "sorry", "you're", "youre", "welcome",
]);

/** Spanish function words, in folded form (no accents). Only words that are not also English. */
const FUNCTION_WORDS_ES = new Set([
  "este", "pues", "bueno", "vale", "venga", "oye", "hola", "buenos", "buenas", "dias", "tardes", "noches", "gracias",
  "muchas", "muchisimas", "por", "favor", "si", "ya", "ahora", "aqui", "ahi", "alli", "el", "la", "los", "las", "un",
  "una", "unos", "unas", "lo", "le", "de", "del", "al", "y", "en", "con", "para", "mi", "mis", "yo", "tu", "te", "se",
  "es", "esta", "estas", "esto", "eso", "ese", "esa", "estoy", "que", "quien", "cuando", "donde", "cual", "como",
  "porque", "hoy", "prueba", "probando", "pruebo", "microfono", "sonido", "funciona", "funcionando", "oyes", "escuchas",
  "escucha", "oigo", "uno", "dos", "tres", "adios", "chao", "hasta", "luego", "pronto", "perdon", "siento", "disculpa",
  "genial", "perfecto", "estupendo", "bien", "muy", "claro", "nada", "algo", "alguien", "otra", "vez", "sobre",
  "acerca", "puedes", "eres", "tal", "va", "xavi",
]);

const MIC_RE = /\b(test(ing|s)?|mic|microphone|(can|do) you hear( me)?|hear me|is this (thing )?(on|working)|sound check|one two( three)?|1 2( 3)?)\b/i;
const SOCIAL_RE = /\b(hi|hey|hello|hiya|yo|good (morning|afternoon|evening|night)|thanks?|thank you|cheers|bye|goodbye|see you|how are you|how('s| is) it going|what('s| is) up|nice to meet you|you('re| are) (great|the best|amazing)|well done|good job|sorry|never mind|no thanks?|great|perfect|nice|cool|awesome|brilliant|lovely)\b/i;
/** A bare question word with nothing after it: the person wants something, but not what. */
const BARE_QUESTION_RE = /^\W*(what|who|when|where|why|which|how)\W*$/i;
const META_RE = /\b(who are you|what are you|what can you do|what do you do|how do you work|what('s| is) your name|are you (there|listening|real|an? (ai|bot|robot))|help me|what can i (ask|say)|how does this work)\b/i;
/** Structure that turns a topic into an ask: question words or an action verb. */
const ASK_STRUCTURE_RE = /\b(what|who|when|where|why|which|how|did|does|do|is|are|has|have|was|were|can|could|should|will|would|show|find|tell|draft|write|reply|send|remind|summari[sz]e|catch|brief|give|leave|hold|wait|search|look|read|open|list|any|anything|everything)\b/i;

// Spanish twins of the patterns above, tested against the folded transcript (see normalize.ts).
const MIC_ES = /\b(prueba|probando|pruebo|microfono|(me )?(oyes|escuchas)|se (me )?oye|me oye|(esto|el microfono) funciona|(esto )?esta funcionando|probando sonido|uno,? dos(,? tres)?)\b/i;
const SOCIAL_ES = /\b(hola|oye|buen(os|as) (dias|tardes|noches)|buenas|(muchas |muchisimas )?gracias|adios|chao|hasta (luego|manana|pronto)|nos vemos|que tal|como (estas|va todo|te va)|perdon|lo siento|disculpa|olvidalo|no importa|no,? gracias|genial|perfecto|estupendo|muy bien|bien hecho|buen trabajo|eres (genial|increible|el mejor|la mejor))\b/i;
const BARE_QUESTION_ES = /^\W*(que|quien|cuando|donde|por que|cual|como)\W*$/i;
const META_ES = /\b(quien eres|que eres|que (puedes|sabes) hacer|que haces|como funcionas|como te llamas|cual es tu nombre|estas (ahi|escuchando)|eres (real|una? (ia|bot|robot))|ayudame|que (te )?puedo (preguntar|decir)|como funciona esto)\b/i;
const ASK_STRUCTURE_ES = /\b(que|quien|quienes|cuando|donde|por que|cual|cuales|como|cuanto|cuantos|hay|tengo|tiene|tienes|es|son|fue|puedes|podrias|deberia|debo|busca|buscar|encuentra|muestra|muestrame|ensename|dime|cuentame|redacta|escribe|responde|contesta|envia|manda|recuerdame|resume|resumeme|ponme|dame|deja|dejalo|espera|lee|abre|algo|alguna|algun|todo)\b/i;

const mic = (t: string, f: string) => MIC_RE.test(t) || MIC_ES.test(f);
const social = (t: string, f: string) => SOCIAL_RE.test(t) || SOCIAL_ES.test(f);
const meta = (t: string, f: string) => META_RE.test(t) || META_ES.test(f);
const isFunctionWord = (w: string) => FUNCTION_WORDS.has(w) || FUNCTION_WORDS_ES.has(w);

function tokens(text: string): string[] {
  return fold(text).replace(/[’']/g, "").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
}

/** Replies are in the request's language, whichever language the user happened to speak in. */
function conversationalReply(t: string, f: string): string {
  const say = tr().voice.turn;
  if (meta(t, f)) return say.meta;
  if (/\b(thanks?|thank you|cheers|well done|good job)\b/i.test(t) || /\b(gracias|bien hecho|buen trabajo)\b/.test(f)) return say.thanks;
  if (/\b(bye|goodbye|see you|good night|never mind|no thanks?)\b/i.test(t) || /\b(adios|chao|hasta (luego|manana|pronto)|nos vemos|buenas noches|olvidalo|no importa)\b/.test(f)) return say.bye;
  if (/\b(how are you|how('s| is) it going)\b/i.test(t) || /\b(que tal|como (estas|va todo|te va))\b/.test(f)) return say.howAreYou;
  if (/\bsorry\b/i.test(t) || /\b(perdon|lo siento|disculpa)\b/.test(f)) return say.sorry;
  return say.hi;
}

/**
 * Classify one transcript. Pure. A recognised everyday question is always a request, whatever
 * else the sentence contains, so the deterministic snapshot routes are never shadowed.
 */
export function classifyTurn(text: string): TurnClass {
  const t = text.trim();
  const f = fold(t);
  const say = tr().voice.turn;
  const all = tokens(t);
  if (all.length === 0) return { kind: "noise", reply: say.empty };
  if (classifyDayQuestion(t)) return { kind: "request" };

  const content = all.filter((w) => !isFunctionWord(w));

  // Nothing content-bearing: a mic test, fillers, a bare greeting-shaped noise.
  if (content.length === 0) {
    if (mic(t, f)) return { kind: "noise", reply: say.noise };
    if (BARE_QUESTION_RE.test(t) || BARE_QUESTION_ES.test(f)) return { kind: "ambiguous", reply: say.bareQuestion };
    if (social(t, f) || meta(t, f)) return { kind: "conversational", reply: conversationalReply(t, f) };
    return { kind: "noise", reply: say.noise };
  }

  // Meta / social sentences with a little content ("how are you today", "what can you do for me").
  if (meta(t, f)) return { kind: "conversational", reply: conversationalReply(t, f) };
  // Social talk with nothing left once the social phrase itself is removed ("how are you today",
  // "thanks a lot"). "thanks, what's next" keeps "next" and stays a request.
  const rest = f.replace(new RegExp(SOCIAL_RE.source, "gi"), " ").replace(new RegExp(SOCIAL_ES.source, "gi"), " ");
  if (social(t, f) && tokens(rest).filter((w) => !isFunctionWord(w)).length === 0) {
    return { kind: "conversational", reply: conversationalReply(t, f) };
  }

  // A fragment: one or two content words and no question or verb around them.
  if (content.length <= 2 && !ASK_STRUCTURE_RE.test(t) && !ASK_STRUCTURE_ES.test(f)) {
    // Quote what was heard, as it was said: no lowercasing, no dropped words ("the deck").
    const topic = t.replace(/^[\s"“'‘¿¡]+|[\s"”'’.,!?;:]+$/g, "");
    return { kind: "ambiguous", reply: say.aboutTopic(topic) };
  }

  return { kind: "request" };
}
