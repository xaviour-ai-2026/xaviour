/**
 * English/Spanish text detection — a small function-word + orthography heuristic.
 *
 * Why not a library: only two languages are supported and the inputs are short
 * (subjects, one message body), so counting common function words is accurate
 * enough and adds no dependency. Pure and content-free: it returns only a
 * language and two counts, never the text or the words it matched.
 */
import type { Language } from "../../lib/i18n/locale";

// Words that are frequent in one language and rare in the other. Tokens shared by
// both (no, me, a, sin…) are deliberately absent — they carry no signal.
const EN = new Set([
  "the", "and", "to", "of", "you", "your", "for", "is", "are", "with", "on", "this", "that", "it", "we",
  "i", "be", "have", "has", "will", "can", "please", "thanks", "thank", "hi", "hello", "from", "at", "our",
  "my", "not", "just", "about", "would", "could", "what", "when", "how", "was", "were", "do", "does", "did",
  "if", "an", "or", "by", "all", "new", "get", "here", "there", "they", "them", "their", "let", "know",
  "meeting", "tomorrow", "today", "regards", "best", "dear", "update", "order", "invoice", "shipped",
]);
const ES = new Set([
  "el", "la", "los", "las", "de", "del", "que", "y", "en", "un", "una", "por", "para", "con", "es", "está",
  "están", "su", "sus", "tu", "tus", "te", "se", "lo", "al", "como", "más", "pero", "mi", "mis", "hola",
  "gracias", "saludos", "favor", "buenos", "buenas", "días", "tardes", "estimado", "estimada", "qué",
  "cuándo", "cómo", "dónde", "reunión", "pedido", "factura", "mañana", "hoy", "ya", "muy", "también",
  "esto", "esta", "este", "nos", "le", "les", "fue", "ser", "hay", "tiene", "puedes", "puede", "quiero",
  "envío", "cita", "nuevo", "nueva", "atentamente", "cuenta", "usted",
]);
const ES_MARKS = /[ñ¿¡áéíóú]/i;

export interface Detection {
  language: Language | null;
  en: number;
  es: number;
}

function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}]+/gu) ?? []).slice(0, 4000);
}

/**
 * Detect the language of one text. Short texts (a subject) need a single clear
 * word; longer texts need a real majority, so a quoted English footer does not
 * flip a Spanish message.
 */
export function detectLanguage(text: string): Detection {
  const words = tokens(text);
  let en = 0;
  let es = 0;
  for (const w of words) {
    if (EN.has(w)) en++;
    else if (ES.has(w)) es++;
  }
  if (ES_MARKS.test(text)) es += 1; // one orthographic bonus per text, not per character
  const top = Math.max(en, es);
  const low = Math.min(en, es);
  const decided = words.length <= 12 ? top >= 1 && top > low : top >= 2 && top >= 1.5 * low;
  return { language: decided ? (es > en ? "es" : "en") : null, en, es };
}

/** Strip reply/forward prefixes (English and Spanish clients) before classifying a subject. */
export function stripSubjectPrefixes(subject: string): string {
  return subject.replace(/^(\s*(re|fw|fwd|rv|reenviar|resp)\s*:\s*)+/i, "");
}

/**
 * Remove quoted history from a message body so only the newest human text is judged:
 * "On … wrote:" / "El … escribió:" blocks, ">"-quoted lines and "-----Original" separators.
 */
export function latestHumanText(body: string): string {
  const lines = body.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    if (/^\s*(on .+ wrote:|el .+ escribió:|-{2,}\s*(original message|mensaje original)|from:\s|de:\s)/i.test(line)) break;
    out.push(line);
  }
  return out.join("\n").trim();
}
