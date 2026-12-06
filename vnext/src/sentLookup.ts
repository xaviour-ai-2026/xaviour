/**
 * Historical Sent lookup (recovery 2026-11-05, "existing relationships"). Production syncs only the last 14 days, so a
 * customer or colleague the user has not emailed recently looked like a stranger ("first contact": Review, no draft).
 * For an AMBIGUOUS sender only (a person, not a broadcast, not the user's organisation, no relationship class, nothing
 * the user sent them in the synced mail), one read-only question is asked of Gmail: "is there any mail in Sent to this
 * address?" (messages.list q="in:sent to:<address>" maxResults=1: ids only, gmail.readonly). The answer is cached per
 * address, persistently (vnext_sent_lookups, migration 0022): "wrote" never expires (it is a fact about the past),
 * "never" for NEGATIVE_TTL_MS. A failed or skipped lookup is "unknown", never "never written": the card then says
 * Xaviour could not check. Runs only inside an ingest run (background or Dock-triggered), at most
 * MAX_SENT_LOOKUPS_PER_RUN new addresses per run, newest mail first; never while a card or the canvas is projected.
 * Evidence of a relationship, not a reason to reply: it only turns first_contact into established (engagement.ts).
 */
import { isUnsolicited, relationshipOf } from "./engagement.ts";
import type { Sys } from "./system.ts";
import { isAutomatedEvent, verifiedFromSelf } from "./trust.ts";
import { HOUR } from "./util.ts";

/** One cached answer: did the user ever send mail to this address (as of `checkedAt`)? Address in lower case. */
export interface SentLookupRow { address: string; wrote: boolean; checkedAt: string }
/** The read-only question itself (GmailAdapter.sentToAddress in production; a stub in tests and scenarios). */
export type SentLookup = (address: string) => Promise<boolean>;

export const MAX_SENT_LOOKUPS_PER_RUN = 10;
/** A "never" answer is re-asked after a week; until then it stands. Mail the user sends later is synced anyway. */
export const NEGATIVE_TTL_MS = 7 * 24 * HOUR;
/** Only senders of mail this recent: the hold on an open Situation's events (0017 open_hold_days), so no open card is left out. */
const LOOKUP_WINDOW_MS = 90 * 24 * HOUR;
/** Plain addresses only: the address goes into a Gmail query, so nothing that could change the query's meaning. */
const PLAIN_ADDRESS_RE = /^[a-z0-9._%+'-]{1,64}@[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;

/** The cached answers, by address. Loaded with the user's state (durable.ts rebuild); absent when the table is not there. */
export class SentHistory {
  private readonly rows = new Map<string, SentLookupRow>();
  constructor(rows: SentLookupRow[] = []) { for (const r of rows) this.rows.set(r.address, r); }
  set(row: SentLookupRow): void { this.rows.set(row.address, row); }
  all(): SentLookupRow[] { return [...this.rows.values()]; }
  /** "history": the user wrote to them; "none": checked, never, within the TTL; "unknown": not checked, expired or failed. */
  basisOf(address: string, nowMs: number): "history" | "none" | "unknown" {
    const r = this.rows.get(address.trim().toLowerCase());
    if (!r) return "unknown";
    if (r.wrote) return "history";
    return nowMs - Date.parse(r.checkedAt) <= NEGATIVE_TTL_MS ? "none" : "unknown";
  }
}

/** Addresses worth one lookup now, newest mail first: ambiguous person senders with no fresh answer. Pure read. */
export function sentLookupCandidates(sys: Sys): string[] {
  if (!sys.sentHistory) return [];
  const since = sys.clock.nowMs() - LOOKUP_WINDOW_MS, out: string[] = [];
  const events = [...sys.log.events].filter((e) => e.type.startsWith("message.") && e.source !== "user").sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  for (const e of events) {
    if (Date.parse(e.occurredAt) < since) break;
    const address = e.meta.author.trim().toLowerCase();
    if (out.includes(address) || !PLAIN_ADDRESS_RE.test(address)) continue;
    if (sys.graph.isSelf(address) || verifiedFromSelf(sys.graph, e) || isAutomatedEvent(sys.graph, e)) continue;
    if (relationshipOf(sys, address) !== "unknown" || isUnsolicited(sys, e)) continue;
    out.push(address);
  }
  return out;
}

export interface SentLookupReport { candidates: number; checked: SentLookupRow[]; failed: number; error: unknown }
/**
 * Ask at most `max` candidates, one at a time. The transport already retries rate limits with backoff; a lookup that
 * still fails ends this run's lookups (nothing is hammered) and is NOT cached, so the address stays "unknown".
 */
export async function runSentLookups(sys: Sys, lookup: SentLookup, opts: { max?: number } = {}): Promise<SentLookupReport> {
  const history = sys.sentHistory;
  const candidates = sentLookupCandidates(sys);
  const report: SentLookupReport = { candidates: candidates.length, checked: [], failed: 0, error: null };
  if (!history) return report;
  for (const address of candidates.slice(0, opts.max ?? MAX_SENT_LOOKUPS_PER_RUN)) {
    let wrote: boolean;
    try { wrote = await lookup(address); }
    catch (err) { report.failed++; report.error = err; break; }
    const row = { address, wrote: wrote === true, checkedAt: sys.clock.now() };
    history.set(row);
    report.checked.push(row);
  }
  return report;
}
