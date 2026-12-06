/**
 * Accent-insensitive form of a transcript for the Spanish routing regexes: lowercase, diacritics
 * stripped (NFD + drop \p{M}, so "¿Qué tengo mañana?" → "que tengo manana"), opening ¿ ¡ removed and
 * trailing . ! ? trimmed. The English regexes keep testing the transcript exactly as heard.
 */
export function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[¿¡]/g, "").trim().replace(/[.!?]+$/, "").trim();
}
