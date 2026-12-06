/**
 * Mailbox language — the THIRD signal in the language priority (after an explicit
 * choice and the browser/device locale): is this person's communication mostly
 * English or Spanish?
 *
 * Inputs are subjects Xaviour ALREADY indexes (message_refs), preferring the
 * user's own sent mail and human conversations. No extra Google call, nothing new
 * stored: the result ({language, confidence, sample}) lives in process memory
 * only and is re-derived after the TTL.
 *
 * Stability (no flip-flopping): the verdict needs a large sample (≥ MIN_SAMPLE
 * decided subjects out of up to 600) and a clear majority (≥ 65%); a handful of
 * new emails cannot move a 600-subject share across that line. A cached verdict
 * additionally only flips when the new one is strong (≥ 75%).
 */
import type { Language } from "../../lib/i18n/locale";
import { detectLanguage, stripSubjectPrefixes } from "./detect";

export interface MailboxLanguage {
  /** null = inconclusive (too little signal, or no clear majority). */
  language: Language | null;
  /** Share of the winning language among decided subjects, 0.5–1. */
  confidence: number;
  /** Weighted number of subjects that were decided either way. */
  sample: number;
}

export interface SubjectRow {
  subject: string;
  sentByMe: boolean;
  category?: string | null;
}

export const MIN_SAMPLE = 30;
const MAJORITY = 0.65;
const FLIP_MAJORITY = 0.75;
const TTL_MS = 30 * 60_000;
const MAX_ROWS = 600;

/** Pure classification over indexed rows (newest first). Sent mail counts double: it is the user's own voice. */
export function classifyMailbox(rows: SubjectRow[]): MailboxLanguage {
  const personal = rows.filter((r) => r.sentByMe || r.category === "human");
  const pool = (personal.length >= MIN_SAMPLE ? personal : rows).slice(0, MAX_ROWS);
  let en = 0;
  let es = 0;
  for (const r of pool) {
    const d = detectLanguage(stripSubjectPrefixes(r.subject));
    const w = r.sentByMe ? 2 : 1;
    if (d.language === "es") es += w;
    else if (d.language === "en") en += w;
  }
  const sample = en + es;
  if (sample < MIN_SAMPLE) return { language: null, confidence: 0, sample };
  const share = es / sample;
  const confidence = Math.max(share, 1 - share);
  const language: Language | null = share >= MAJORITY ? "es" : 1 - share >= MAJORITY ? "en" : null;
  return { language, confidence: Number(confidence.toFixed(3)), sample };
}

/** Hysteresis: a previous verdict survives unless the new one is strong in the other direction. */
export function stabilize(prev: MailboxLanguage | null, next: MailboxLanguage): MailboxLanguage {
  if (!prev?.language || !next.language || prev.language === next.language) return next.language ? next : prev ?? next;
  return next.confidence >= FLIP_MAJORITY ? next : prev;
}

const cache = new Map<string, { at: number; value: MailboxLanguage }>();

/**
 * Cached per tenant. `load` returns the newest indexed rows (an RLS-scoped read of
 * message_refs in production); any failure is simply "inconclusive".
 */
export async function mailboxLanguageFor(tenantKey: string, load: () => Promise<SubjectRow[]>, now = Date.now()): Promise<MailboxLanguage | null> {
  const hit = cache.get(tenantKey);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  let rows: SubjectRow[];
  try {
    rows = await load();
  } catch {
    return hit?.value ?? null;
  }
  const value = stabilize(hit?.value ?? null, classifyMailbox(rows));
  cache.set(tenantKey, { at: now, value });
  return value;
}

export function _resetMailboxCacheForTests(): void {
  cache.clear();
}
