/**
 * Read-only baseline of how the owner's feedback is going (first usable V1, 2026-11-12). No table, no dashboard: one
 * function over the stored state the app already keeps (events + the corrections journal), rebuilt the way the app
 * rebuilds it. It counts what the user reviewed and why, names repeats, and draws a small fixed sample of quiet cards
 * for the owner to check by eye (quiet mistakes are the ones feedback alone never shows).
 * Nothing here is an accuracy figure: a handful of taps is a baseline, not a measurement of the product.
 */
import { explainAttention } from "../attention.ts";
import { senderOrg } from "../consequence.ts";
import { derive } from "../derive.ts";
import { marksOf } from "../system.ts";
import { sha256 } from "../util.ts";
import { rebuild, type UserState } from "./durable.ts";

/** Families only the user's word settles (attention.ts NEVER_AGES): a card holding one that had to be brought back or flagged is a failure to count. */
const CONSEQUENTIAL = new Set(["payment_failure", "account_past_due", "suspension_risk", "security_violation", "account_control_change", "security_urgent"]);
const TIMED = new Set(["EVENT_UPCOMING", "EVENT_PASSED"]);

export interface FeedbackReport {
  reviewed: number; right: number; wrong: number;
  /** Reasons given with "got this wrong" ("none" = the tap alone). */
  wrongReasons: Record<string, number>;
  /** Every other journaled decision or correction, by name. */
  otherActions: Record<string, number>;
  /** Sender organisations with two or more "wrong" taps. */
  repeatedWrong: { org: string; count: number }[];
  bookingTimingMistakes: number;
  consequentialFailures: number;
  /** Journal entries whose card no longer exists (mail deleted since). */
  unmatched: number;
  quietTotal: number;
  quietSample: { title: string; from: string; at: string; reason: string }[];
}

export function feedbackReport(state: UserState, opts: { now: string; reconcile?: boolean; sample?: number }): FeedbackReport {
  const { sys, ids } = rebuild(state, { now: opts.now, reconcile: opts.reconcile });
  const r: FeedbackReport = { reviewed: 0, right: 0, wrong: 0, wrongReasons: {}, otherActions: {}, repeatedWrong: [], bookingTimingMistakes: 0, consequentialFailures: 0, unmatched: 0, quietTotal: 0, quietSample: [] };
  const wrongByOrg = new Map<string, number>();
  for (const a of state.actions) {
    const anchor = ids.toMemory.get(a.situationKey), sid = anchor ? sys.correlator.situationOf(anchor) : undefined;
    const sit = sid ? sys.store.get(sid) : null;
    if (!sit) r.unmatched++;
    const mail = sit ? sys.correlator.eventsOf(sit.id).filter((e) => e.source !== "user") : [];
    const families = sit ? derive(sys.correlator, sys.items, sys.graph, sit.id, marksOf(sys)).notices.flatMap((n) => n.families) : [];
    const wrong = a.action === "xaviour_got_this_wrong";
    if (a.action === "xaviour_got_this_right") { r.reviewed++; r.right++; }
    else if (wrong) {
      r.reviewed++; r.wrong++;
      const why = a.params.aspect ?? "none"; r.wrongReasons[why] = (r.wrongReasons[why] ?? 0) + 1;
      if (mail[0]) { const org = senderOrg(mail[0].meta.author); wrongByOrg.set(org, (wrongByOrg.get(org) ?? 0) + 1); }
      if (why === "timing" || (sit && TIMED.has(explainAttention(sys, sit).reason))) r.bookingTimingMistakes++;
    } else r.otherActions[a.action] = (r.otherActions[a.action] ?? 0) + 1;
    // The user had to bring a consequential card back, or flag it: Xaviour had it wrong where it matters most.
    if ((wrong || a.action === "this_is_mine") && families.some((f) => CONSEQUENTIAL.has(f))) r.consequentialFailures++;
  }
  r.repeatedWrong = [...wrongByOrg].filter(([, n]) => n >= 2).map(([org, count]) => ({ org, count })).sort((x, y) => y.count - x.count);
  // A fixed sample for the day: ordered by a hash of the card's first stored mail and the date, so a re-run shows the same cards.
  const quiet = sys.store.all(state.session).filter((s) => s.state !== "merged").flatMap((s) => {
    const a = explainAttention(sys, s), first = sys.correlator.eventsOf(s.id).filter((e) => e.source !== "user")[0];
    return a.level === "quiet" && first ? [{ key: sha256(`${opts.now.slice(0, 10)}|${ids.toDurable.get(first.id) ?? first.id}`), title: first.meta.title ?? "", from: first.meta.author, at: first.occurredAt, reason: a.reason }] : [];
  });
  r.quietTotal = quiet.length;
  r.quietSample = quiet.sort((x, y) => x.key.localeCompare(y.key)).slice(0, opts.sample ?? 10).map(({ key: _key, ...rest }) => rest);
  return r;
}
