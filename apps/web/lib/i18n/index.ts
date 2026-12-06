/**
 * Dictionary lookup shared by server and client. `dict(language)` is the only
 * way copy is chosen; both dictionaries are plain typed objects (no dependency).
 */
import { en, type Dict } from "./en";
import { es } from "./es";
import type { Language } from "./locale";

export type { Dict } from "./en";
export * from "./locale";

const DICTS: Record<Language, Dict> = { en, es };

export function dict(language: Language): Dict {
  return DICTS[language] ?? en;
}

/** Relative "ago" phrase in the given language (shared by server copy and UI). */
export function agoText(language: Language, iso: string, now = Date.now()): string {
  const t = dict(language).common.time;
  const mins = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000));
  if (!Number.isFinite(mins) || mins < 1) return t.justNow;
  if (mins < 60) return t.minutesAgo(mins);
  const hours = Math.round(mins / 60);
  if (hours < 24) return t.hoursAgo(hours);
  return t.daysAgo(Math.round(hours / 24));
}
