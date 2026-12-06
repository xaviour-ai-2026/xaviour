/**
 * Supported locales and the pure normalisation rules shared by server and client.
 *
 * Everything that decides a language funnels through `normalizeLocale`, so the
 * only values that can ever reach a prompt, a cookie, the database or the UI are
 * the seven allow-listed tags below. Raw input (Accept-Language, a stored JSON
 * value, a request body) is never passed on — only its normalised form.
 */

export const SUPPORTED_LOCALES = ["en", "en-IE", "en-GB", "en-US", "es", "es-ES", "es-MX"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export type Language = "en" | "es";
/** Where the resolved language came from (priority order). */
export type LanguageSource = "explicit" | "browser" | "mailbox" | "default";
/** The user-facing control: Automatic, English or Español. */
export type LanguageChoice = "auto" | Language;

export const DEFAULT_LOCALE: SupportedLocale = "en";

const BY_LOWER = new Map(SUPPORTED_LOCALES.map((l) => [l.toLowerCase(), l]));

/**
 * Map any tag onto a supported locale, or null. Exact matches win (es-mx → es-MX);
 * an unsupported region of a supported language falls back to the bare language
 * (es-AR → es, en-AU → en); anything else (fr, zh-Hant, garbage) is null.
 */
export function normalizeLocale(raw: unknown): SupportedLocale | null {
  if (typeof raw !== "string") return null;
  const tag = raw.trim().replace(/_/g, "-").toLowerCase();
  if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(tag)) return null;
  const exact = BY_LOWER.get(tag);
  if (exact) return exact;
  return BY_LOWER.get(tag.split("-")[0]!) ?? null;
}

export function languageOf(locale: SupportedLocale): Language {
  return locale.startsWith("es") ? "es" : "en";
}

export function isLanguageChoice(v: unknown): v is LanguageChoice {
  return v === "auto" || v === "en" || v === "es";
}

/**
 * The first supported locale in an Accept-Language header, honouring q-values.
 * Null when the header is absent or names only unsupported languages (the
 * "inconclusive" case that lets the mailbox signal decide). Bounded parsing:
 * a hostile header can never cost more than a few dozen entries.
 */
export function parseAcceptLanguage(header: string | null | undefined): SupportedLocale | null {
  if (!header) return null;
  const entries = header.slice(0, 512).split(",").slice(0, 32).map((part, i) => {
    const [tag, ...params] = part.trim().split(";");
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const weight = q ? Number(q.slice(2)) : 1;
    return { tag: tag ?? "", weight: Number.isFinite(weight) ? weight : 0, i };
  });
  entries.sort((a, b) => b.weight - a.weight || a.i - b.i);
  for (const e of entries) {
    if (e.weight <= 0) continue;
    const n = normalizeLocale(e.tag);
    if (n) return n;
  }
  return null;
}

/**
 * The Intl locale for dates and numbers. A bare language keeps the product's
 * established regional formatting (en → en-IE, as before this change; es → es-ES).
 */
export function dateLocale(locale: SupportedLocale): string {
  if (locale === "en") return "en-IE";
  if (locale === "es") return "es-ES";
  return locale;
}

/** The locale to store for an explicit choice: keep the device's region when it matches. */
export function localeForChoice(language: Language, deviceLocale: SupportedLocale | null): SupportedLocale {
  if (deviceLocale && languageOf(deviceLocale) === language) return deviceLocale;
  return language === "es" ? "es-ES" : "en-IE";
}

/** Human name of a language in that language — for the settings control. */
export const LANGUAGE_NAMES: Record<Language, string> = { en: "English", es: "Español" };
