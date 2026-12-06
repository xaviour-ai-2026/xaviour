/**
 * Request-scoped language for server code that writes user-facing text.
 *
 * Why AsyncLocalStorage: the resolved language must reach snapshot copy, card
 * reasons, deterministic Ask answers and voice replies — dozens of functions
 * several calls deep, including the background sync a request starts. Node's
 * AsyncLocalStorage carries the value through every await and into work
 * started inside the request, so none of those signatures change. Code running
 * outside any request (tests, timers) reads English, the previous behaviour.
 * AI prompts take the language as an explicit argument instead (testable seam).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { dict, type Dict } from "../../lib/i18n";
import { dateLocale, type Language, type SupportedLocale } from "../../lib/i18n/locale";
import type { AuthenticatedUser } from "../identity";
import { resolveRequestLocale, type ResolvedLocale } from "./resolve";

interface LocaleScope {
  language: Language;
  locale: SupportedLocale;
}

const als = new AsyncLocalStorage<LocaleScope>();

export function runWithLocale<T>(scope: LocaleScope, fn: () => T): T {
  return als.run({ language: scope.language, locale: scope.locale }, fn);
}

/**
 * Run shared background work (the Tidy pump serves every user from one loop) with NO request
 * language, so it never inherits the language of whichever request happened to start it.
 */
export function runOutsideRequest<T>(fn: () => T): T {
  return als.exit(fn);
}

export function currentLanguage(): Language {
  return als.getStore()?.language ?? "en";
}

export function currentLocale(): SupportedLocale {
  return als.getStore()?.locale ?? "en";
}

/** Dictionary for the current request's language. */
export function tr(): Dict {
  return dict(currentLanguage());
}

/** Intl locale for dates in server-written copy (replaces the hardcoded en-IE / en-GB). */
export function currentDateLocale(): string {
  return dateLocale(currentLocale());
}

/** Resolve the request's language (one resolver, see resolve.ts) and run the handler inside it. */
export async function withRequestLocale<T>(request: Request, user: AuthenticatedUser | null, fn: (resolved: ResolvedLocale) => Promise<T>): Promise<T> {
  const resolved = await resolveRequestLocale(user, request.headers.get("accept-language"));
  return runWithLocale(resolved, () => fn(resolved));
}
