/**
 * THE language decision — one function for web pages, the data API, mobile and
 * voice. Priority (owner, 2026-09-26):
 *
 *   1. explicit Xaviour preference (users.preferences)
 *   2. browser / device locale (Accept-Language)
 *   3. dominant language of the indexed mailbox
 *   4. English
 *
 * Output is always an allow-listed locale; the raw Accept-Language header and
 * stored JSON never leave this module. When the browser and a STRONG mailbox
 * verdict disagree, the browser still wins (no silent switching) and
 * `mailboxSuggests` lets Settings offer the other language as a one-tap choice.
 */
import { withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "../identity";
import { readLanguagePreference, type LanguagePreference } from "../identity/preferences";
import { DEFAULT_LOCALE, languageOf, parseAcceptLanguage, type Language, type LanguageChoice, type LanguageSource, type SupportedLocale } from "../../lib/i18n/locale";
import { mailboxLanguageFor, type MailboxLanguage, type SubjectRow } from "./mailboxLanguage";

export interface ResolvedLocale {
  locale: SupportedLocale;
  language: Language;
  source: LanguageSource;
  choice: LanguageChoice;
  mailboxSuggests: Language | null;
}

/** A mailbox verdict this confident is worth surfacing as a suggestion when the browser disagrees. */
export const STRONG_MAILBOX = 0.8;

export function resolveLocale(input: {
  preference: LanguagePreference | null;
  acceptLanguage: string | null;
  mailbox: MailboxLanguage | null;
}): ResolvedLocale {
  const { preference, mailbox } = input;
  if (preference) return { locale: preference.locale, language: preference.language, source: "explicit", choice: preference.language, mailboxSuggests: null };
  const browser = parseAcceptLanguage(input.acceptLanguage);
  if (browser) {
    const lang = languageOf(browser);
    const disagrees = mailbox?.language && mailbox.language !== lang && mailbox.confidence >= STRONG_MAILBOX;
    return { locale: browser, language: lang, source: "browser", choice: "auto", mailboxSuggests: disagrees ? mailbox!.language : null };
  }
  if (mailbox?.language) return { locale: mailbox.language, language: mailbox.language, source: "mailbox", choice: "auto", mailboxSuggests: null };
  return { locale: DEFAULT_LOCALE, language: "en", source: "default", choice: "auto", mailboxSuggests: null };
}

/** Newest indexed subjects for this tenant — an RLS-scoped read of data Xaviour already holds. */
async function loadSubjects(user: AuthenticatedUser): Promise<SubjectRow[]> {
  return withTenantTransaction(user, async ({ client }) => {
    const r = await client.query<{ subject: string; sent_by_me: boolean; category: string | null }>(
      `SELECT subject, sent_by_me, category FROM message_refs ORDER BY received_at DESC NULLS LAST LIMIT 600`,
    );
    return r.rows.map((x) => ({ subject: x.subject, sentByMe: x.sent_by_me, category: x.category }));
  });
}

/** Test seam: replace the index reader (unit tests run without Postgres). */
let subjectLoader: (user: AuthenticatedUser) => Promise<SubjectRow[]> = loadSubjects;
let preferenceReader: (user: AuthenticatedUser) => Promise<LanguagePreference | null> = readLanguagePreference;
export function _setResolverSeamsForTests(seams: { subjects?: typeof subjectLoader; preference?: typeof preferenceReader } | null): void {
  subjectLoader = seams?.subjects ?? loadSubjects;
  preferenceReader = seams?.preference ?? readLanguagePreference;
}

/**
 * Resolve for a request. Signed-out visitors (the access gate) have only the
 * browser signal. The mailbox is consulted only when there is no explicit
 * choice (it can then decide, or power the Settings hint); it is cached in memory.
 */
export async function resolveRequestLocale(user: AuthenticatedUser | null, acceptLanguage: string | null): Promise<ResolvedLocale> {
  if (!user) return resolveLocale({ preference: null, acceptLanguage, mailbox: null });
  const preference = await preferenceReader(user);
  const mailbox = preference ? null : await mailboxLanguageFor(user.tenantId, () => subjectLoader(user));
  return resolveLocale({ preference, acceptLanguage, mailbox });
}
