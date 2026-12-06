/**
 * Per-user preferences (users.preferences, migration 0014) — today only the
 * explicit language choice.
 *
 * Reads and writes run inside the caller's tenant transaction, so FORCE RLS
 * (tenant_isolation on users) decides which row is visible — the statement
 * never names another tenant and could not reach one if it tried. Everything
 * read back is re-validated against the allow-list: a corrupt or hand-edited
 * value degrades to "Automatic", it is never trusted or passed on raw.
 * Only an EXPLICIT choice is stored; inferred languages are never persisted.
 */
import { withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "./index";
import { languageOf, localeForChoice, normalizeLocale, type Language, type LanguageChoice, type SupportedLocale } from "../../lib/i18n/locale";

export interface LanguagePreference {
  locale: SupportedLocale;
  language: Language;
  languageSource: "explicit";
}

/** Validate a stored preferences object; anything off-shape means "no explicit choice". */
export function parseLanguagePreference(raw: unknown): LanguagePreference | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (p.languageSource !== "explicit") return null;
  const locale = normalizeLocale(p.locale);
  if (!locale || (p.language !== "en" && p.language !== "es") || languageOf(locale) !== p.language) return null;
  return { locale, language: p.language, languageSource: "explicit" };
}

/**
 * Short in-process cache: /api/data is polled every few seconds and the choice changes rarely.
 * A write on THIS process updates it at once; another task sees a change within CACHE_MS.
 */
const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; value: LanguagePreference | null }>();
const cacheKey = (u: AuthenticatedUser) => `${u.tenantId}|${u.userId}`;

/** The explicit language choice, or null (Automatic). Missing user row / DB outage → null, never a throw. */
export async function readLanguagePreference(user: AuthenticatedUser): Promise<LanguagePreference | null> {
  const hit = cache.get(cacheKey(user));
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  try {
    const value = await withTenantTransaction(user, async ({ client, userId }) => {
      const r = await client.query<{ preferences: unknown }>(`SELECT preferences FROM users WHERE id = $1`, [userId]);
      return parseLanguagePreference(r.rows[0]?.preferences);
    });
    cache.set(cacheKey(user), { at: Date.now(), value });
    return value;
  } catch {
    return null; // not cached: the next request retries
  }
}

/**
 * Save the control's value. "auto" removes the language keys (other future keys
 * survive); "en"/"es" store the normalised locale — the device's own region when
 * it speaks that language (es-MX stays es-MX), otherwise es-ES / en-IE.
 */
export async function writeLanguagePreference(
  user: AuthenticatedUser,
  choice: LanguageChoice,
  deviceLocale: SupportedLocale | null,
): Promise<LanguagePreference | null> {
  const pref: LanguagePreference | null =
    choice === "auto" ? null : { locale: localeForChoice(choice, deviceLocale), language: choice, languageSource: "explicit" };
  await withTenantTransaction(user, async ({ client, userId }) => {
    const r = pref
      ? await client.query(`UPDATE users SET preferences = preferences || $2::jsonb, updated_at = now() WHERE id = $1`, [userId, JSON.stringify(pref)])
      : await client.query(`UPDATE users SET preferences = preferences - 'locale' - 'language' - 'languageSource', updated_at = now() WHERE id = $1`, [userId]);
    if (r.rowCount !== 1) throw new Error("preferences: user row not found");
  });
  cache.set(cacheKey(user), { at: Date.now(), value: pref });
  return pref;
}
