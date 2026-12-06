/**
 * The language instruction appended to every model-backed prompt.
 *
 * Built ONLY from the two-value Language type, via a fixed table — no request
 * header, stored JSON or user text is ever interpolated, so a locale value can
 * never carry an instruction into a prompt (prompt-injection defence).
 * Quoted email content, names and subjects are always kept in their original
 * language; Xaviour never translates source material.
 */
import type { Language } from "../../lib/i18n/locale";
import { detectLanguage, latestHumanText } from "./detect";

const NAME: Record<Language, string> = { en: "English", es: "Spanish" };

/** For Ask, summaries, compose shaping, adjudication reasons and voice: the user's Xaviour language. */
export function languageDirective(language: Language): string {
  return `LANGUAGE: Write every sentence you produce in ${NAME[language]}. Keep quoted email text, names, subjects and other source material exactly as written, in their original language; never translate them.`;
}

export interface DraftLanguage {
  /** The user's Xaviour (UI) language. */
  ui: Language;
  /** Language of the latest meaningful human message in the thread; null = undetermined. */
  conversation: Language | null;
  /** The user explicitly asked for a language (e.g. "reply in Spanish"). */
  override?: Language | null;
}

/** Explicit request > the conversation's language > the user's UI language. */
export function draftTargetLanguage(l: DraftLanguage): Language {
  return l.override ?? l.conversation ?? l.ui;
}

/** For reply drafts: the reply follows the conversation, not the UI, unless the user asked otherwise. */
export function draftLanguageDirective(l: DraftLanguage): string {
  const target = draftTargetLanguage(l);
  const why = l.override ? "the user asked for it" : l.conversation ? "it is the language of this conversation" : "it is the user's language";
  return `LANGUAGE: Write the reply (subject and body) in ${NAME[target]} — ${why}. Write the "intent" sentence in ${NAME[l.ui]}. Keep quoted text, names and subjects exactly as written; never translate them.`;
}

/**
 * The conversation's language: the newest message whose own (unquoted) text is
 * decidable wins — so a mixed thread follows its most recent meaningful human
 * message, and a one-word "ok" or an empty forward is skipped.
 */
export function conversationLanguage(messagesNewestFirst: { body: string }[]): Language | null {
  for (const m of messagesNewestFirst) {
    const text = latestHumanText(m.body);
    if (text.split(/\s+/).filter(Boolean).length < 3) continue;
    const d = detectLanguage(text);
    if (d.language) return d.language;
  }
  return null;
}

/**
 * An explicit language request in an Ask/revise instruction: "in Spanish", "en inglés", "al español",
 * "translate it to English". A bare mention ("our Spanish supplier") is NOT a request.
 */
export function requestedLanguage(instruction: string): Language | null {
  const t = instruction.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  const ask = (words: string) => new RegExp(`\\b(in|into|to|en|al|a)\\s+(${words})\\b`).test(t);
  if (ask("spanish|espanol|castellano")) return "es";
  if (ask("english|ingles")) return "en";
  return null;
}
