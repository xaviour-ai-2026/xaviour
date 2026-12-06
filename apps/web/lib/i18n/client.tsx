"use client";
/**
 * Client side of i18n: the root layout resolves the locale on the SERVER (one
 * resolution function, see server/i18n/resolve.ts) and hands it down here, so
 * the first paint is already in the user's language — no flash, no client guess.
 */
import { createContext, useContext, useMemo } from "react";
import { dict, dateLocale, type Dict, type Language, type LanguageChoice, type LanguageSource, type SupportedLocale } from "./index";

export interface LocaleInfo {
  locale: SupportedLocale;
  language: Language;
  source: LanguageSource;
  /** The saved control value: "auto" unless the user chose English or Español. */
  choice: LanguageChoice;
  /** Set when the mailbox strongly disagrees with the browser (settings shows a hint, never auto-switches). */
  mailboxSuggests: Language | null;
}

const FALLBACK: LocaleInfo = { locale: "en", language: "en", source: "default", choice: "auto", mailboxSuggests: null };
const Ctx = createContext<LocaleInfo>(FALLBACK);

export function LocaleProvider({ value, children }: { value: LocaleInfo; children: React.ReactNode }) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLocaleInfo(): LocaleInfo {
  return useContext(Ctx);
}

/** `t` = the dictionary for the resolved language; `fmt` = the Intl locale for dates. */
export function useT(): { t: Dict; language: Language; locale: SupportedLocale; fmt: string } {
  const info = useContext(Ctx);
  return useMemo(() => ({ t: dict(info.language), language: info.language, locale: info.locale, fmt: dateLocale(info.locale) }), [info.language, info.locale]);
}
