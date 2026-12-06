/**
 * Policy mapper — the ONLY place a SemanticView becomes a destination.
 * Deterministic and small: a handful of rules over the six dimensions.
 * Order (locked): user rule → protected → action_required/conversation →
 * lane fit (Reference = settled records · Safe Noise = stale bulk/marketing/
 * status) → confidence from independent evidence (≥3 supports, 0 opposing).
 * Used for BOTH the deterministic view and, in shadow mode, the view Sonnet
 * returns — the AI never picks a Gmail operation, only a description.
 */
import type { MessageMetadata } from "../google/gmail";
import type { LearnedRule } from "./preferences";
import { WINDOWS, type SemanticView, type Signal } from "./semantics";
import { dict } from "../../lib/i18n";
import type { Language } from "../../lib/i18n/locale";
import { currentLanguage } from "../i18n/context";

// Signal lines are generated in ENGLISH on purpose: they are stored (ledger, pending
// decisions), fed to the adjudicator and parsed (`N mails from`). Other languages
// translate them at display time with signalText() below.
const EN = dict("en").engine.policy;
const P = EN.signal;

export type Confidence = "high" | "uncertain" | "protected" | "actionable";
export type Lane = "safe_noise" | "reference" | "needs_judgment";
export type Destination = "today_review" | "waiting" | "reference" | "safe_noise" | "keep_protected" | "review_uncertain";

export interface Decision {
  messageId: string;
  proposedLane: Lane;
  confidence: Confidence;
  /** Where the policy says this mail belongs, independent of the proposed lane. */
  destination: Destination;
  semantic: SemanticView;
  signals: Signal[];
  supporting: number;
  opposing: number;
  userRule?: LearnedRule;
  protectedFamily?: string;
  actionableReason?: string;
  summary: string;
}

const sig = (name: string, weight: 1 | -1 | 0, detail: string): Signal => ({ name, weight, detail });

/**
 * Every UNCERTAIN summary starts with this — the one marker the Tidy job uses
 * to tell "parked in Review for your decision" from "left alone by a guardrail".
 */
export const REVIEW_SUMMARY_PREFIX = "Uncertain — ";
export const isReviewSummary = (summary: string): boolean => summary.startsWith(REVIEW_SUMMARY_PREFIX);

/* ── Upcoming event / deadline veto (Auto Handle safety, 2026-10-06) ──
 * A bulk or service sender can wrap an event in marketing shape ("Reminder: your event starts tomorrow —
 * RSVP by Friday"), which the lane signals alone rate HIGH. Event timing, registration/attendance,
 * RSVP, appointments, reservations, deadlines and required preparation are consequential: they are never
 * archived automatically. Generic marketing that merely carries a date is NOT vetoed — the rules require
 * event/deadline semantics (an event noun with timing, a confirmed registration, an RSVP/deadline, or
 * preparation wording). A past occurrence (relative timing words on mail older than 14 days) may still
 * become routine; anything else uncertain fails closed. Subject-only on purpose: it is what every path has. */
const EVENT_NOUN_RE = /\b(event|webinar|meet-?up|workshop|conference|summit|seminar|masterclass|session|class|course|training|appointment|reservation|booking|registration|attendance|ticket(s)?|rsvp|invite|invitation|agenda|open day|hackathon|concert|gig|ceremony|interview|demo day)\b/i;
const EVENT_TIMING_RE = /\b(today|tonight|tomorrow|this (week|weekend|evening|morning|afternoon)|next (week|mon|tue|wed|thu|fri|sat|sun)[a-z]*|(mon|tues?|wednes|thurs?|fri|satur|sun)day|starts?|begins?|kicks? off|doors open|at \d{1,2}(:\d{2}\s?(am|pm)?|\s?(am|pm))\b|\d{1,2}:\d{2}\b|on (mon|tue|wed|thu|fri|sat|sun)[a-z]*|\d{1,2}(st|nd|rd|th)? (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{1,2}\b)/i;
const EVENT_RELATIVE_RE = /\b(today|tonight|tomorrow|this (week|weekend|evening|morning|afternoon))\b/i;
// Confirmed participation: event-ish nouns only ("your request has been accepted", "your place is reserved" are generic).
const EVENT_CONFIRMED_RE = /\b(registration|attendance|booking|reservation|appointment|ticket|seat|enrol?lment)\s+(is\s+|has been\s+|was\s+)?(confirmed|approved|accepted|reserved|secured|scheduled|rescheduled|moved|changed|cancelled)\b|\b(you'?re|you are) (registered|confirmed|booked)\b|\bsee you (on|at|there|tomorrow)\b/i;
// Deadlines with participation verbs. Commerce verbs (book/pay/renew/return "by Sunday for 10% off") are marketing or already covered by COMMERCIAL/ACTIONABLE.
const EVENT_DEADLINE_RE = /\b(rsvp|respond|reply|register|sign up|submit|apply|confirm your (attendance|place|spot|seat))\s+(it\s+|now\s+)?(by|before|until|no later than)\b|\bdeadline\b|\brsvp\b/i;
const EVENT_PREP_RE = /\b(what to bring|please bring|bring your|prepare for|before you arrive|arrive (early|by)|check[- ]?in (opens|details|instructions)|joining (link|details|instructions)|how to join|your (link|access) (to join|for)|dial[- ]?in)\b/i;
/** Price/offer wording: an event noun with timing inside a promotion is marketing, not a commitment. */
const EVENT_PROMO_RE = /\b(\d+\s?% off|sale|discount|deal|offer|voucher|promo|free (delivery|shipping)|early[- ]?bird|last call)\b/i;
const EVENT_PAST_DAYS = 14;
/** Even a confirmed registration or deadline is history after this: the backlog must be able to clear. */
const EVENT_STALE_DAYS = 90;

/** Why a subject reads as an upcoming event/deadline, or null when it does not. Exported for tests and explanations. */
export function eventVetoReason(subject: string, ageDays: number): string | null {
  const s = subject.replace(/\s+/g, " ");
  if (ageDays > EVENT_STALE_DAYS) return null; // a season-old registration or deadline is over
  if (EVENT_CONFIRMED_RE.test(s)) return "confirmed registration, booking or appointment";
  if (EVENT_DEADLINE_RE.test(s)) return "RSVP or deadline";
  if (EVENT_PREP_RE.test(s)) return "preparation or joining instructions";
  if (EVENT_NOUN_RE.test(s) && EVENT_TIMING_RE.test(s) && !EVENT_PROMO_RE.test(s)) {
    // A relative time on old mail is a past occurrence: no longer upcoming, may be routine. Absolute dates stay vetoed (not parsed → fail closed).
    if (EVENT_RELATIVE_RE.test(s) && ageDays > EVENT_PAST_DAYS) return null;
    return "upcoming event timing";
  }
  return null;
}

/*
 * Transactional guard (21 Nov 2026, owner's ask before the external beta). A sender that carries an unsubscribe header
 * is "bulk", and bulk mail whose subject matched none of the protective word lists used to fall through to marketing at
 * high confidence: "Your purchase from …", "Your coach ticket", "Your delivery is scheduled", "Ticket #4521 has been
 * updated" were all cleared as noise. This names transactional mail directly, from the subject and the sender's mailbox
 * name, and mapPolicy refuses the noise lane for it whatever else says otherwise (also a learned "safe noise" rule).
 * It fails closed: a promotion that happens to say "your order" is kept too. Mail kept here stays in the inbox, where
 * the Brief reads it.
 */
const TX_SUBJECT_RE = /\b(receipt|invoice|e-?tickets?|boarding pass|itinerary|statement|refund(ed)?|tracking (number|update|details)|order (confirm\w*|number|update|status|#?\s?\d{3,})|booking (confirm\w*|reference|ref\b|number|#?\s?\d{3,})|reservation (confirm\w*|number)|payment (received|confirm\w*|failed|declined|due|reminder)|proof of (purchase|payment)|ticket\s?#\s?\d+|(has|have) been (shipped|dispatched|delivered|updated|refunded|charged|cancell?ed|confirmed|rescheduled|renewed)|out for delivery|ready (for|to) (collection|collect|pick ?up))\b/i;
const TX_YOUR_RE = /\byour\s+(?:[\w-]+\s+){0,2}?(purchase|order|booking|reservation|tickets?|delivery|parcel|package|shipment|appointment|voucher|rental|car hire|payment|bill|claim|return|warranty)\b/i;
const TX_MAILBOX_RE = /^(receipts?|billing|invoices?|orders?|bookings?|reservations?|tickets?|payments?|statements?|shipping|delivery|dispatch|returns?)(?:[._+-]|$)/i;
/** Why a message reads as transactional (a record of something the user bought, booked, paid or is owed), or null. Pure; exported for tests. */
export function transactionalReason(subject: string, fromEmail: string): string | null {
  const s = subject.replace(/\s+/g, " ");
  if (TX_SUBJECT_RE.test(s)) return "transaction wording";
  if (TX_YOUR_RE.test(s)) return "about the user's own order, booking or delivery";
  if (TX_MAILBOX_RE.test(fromEmail.trim().toLowerCase().split("@")[0] ?? "")) return "sent from a receipts, orders or bookings mailbox";
  return null;
}

/** Map a semantic view (deterministic or AI-suggested) to a destination + confidence for a proposed lane. */
export function mapPolicy(m: MessageMetadata, v: SemanticView, proposedLane: Exclude<Lane, "needs_judgment">, ctx: { senderCount: number }, rule?: LearnedRule): Decision {
  const labels = m.labelIds ?? [];
  const S: Signal[] = [];
  const done = (confidence: Confidence, destination: Destination, protectedFamily?: string): Decision => {
    const supporting = S.filter((s) => s.weight === 1).length;
    const opposing = S.filter((s) => s.weight === -1).length;
    const summary =
      confidence === "actionable" ? "Actionable — needs you; never auto-filed"
      : confidence === "protected" ? `Protected (${protectedFamily}) — never auto-mutates`
      : confidence === "high" ? `High — ${supporting} supporting signals, none opposing`
      : `${REVIEW_SUMMARY_PREFIX}${supporting} supporting, ${opposing} opposing → Review`;
    return { messageId: m.id, proposedLane, confidence, destination, semantic: v, signals: S, supporting, opposing, userRule: rule, protectedFamily, actionableReason: v.actionableReason, summary };
  };

  // 1. USER RULE — absolute.
  if (rule) {
    const scope = rule.when ? P.familyScope(rule.when.familyLabel) : "";
    if (rule.verdict === "never_auto_handle" || rule.verdict === "keep_in_inbox") { S.push(sig("user_rule", -1, P.ruleVerdict(rule.verdict.replace(/_/g, " "), scope, rule.reason))); return done("protected", "keep_protected", "user_rule"); }
    // A lane rule is a preference about ROUTINE mail from this sender. It never files a protected,
    // actionable or account/security message (2026-09-06): those fall through to the guardrails below.
    // 21 Nov 2026: a record (receipt, order, booking) is consequential too: a "safe noise" rule on a sender must not file its receipts.
    const consequential = v.risk === "protected" || v.intent === "action_required" || v.intent === "security_account" || v.intent === "transaction_record"
      || eventVetoReason(m.subject, v.ageDays) !== null || transactionalReason(m.subject, m.fromEmail) !== null;
    if ((rule.verdict === "safe_noise" || rule.verdict === "reference") && !consequential) {
      const ok = rule.verdict === proposedLane;
      S.push(sig("user_rule", ok ? 1 : -1, P.rulePins(rule.verdict.replace("_", " "), scope, rule.reason)));
      return ok ? done("high", rule.verdict) : done("protected", rule.verdict, "user_rule_other_lane");
    }
  }

  // 2. GUARDRAILS — protected risk and actionable intent never file.
  // 2a. Upcoming event / deadline / registration wording (Auto Handle safety): consequential, never auto-filed.
  const eventWhy = eventVetoReason(m.subject, v.ageDays);
  if (eventWhy) { S.push(sig("upcoming_event", -1, P.neverAutoMutates(`upcoming_event: ${eventWhy}`))); return done("protected", "keep_protected", "upcoming_event"); }
  if (v.risk === "protected") { S.push(sig(v.protectedBy ?? "protected", -1, P.neverAutoMutates(String(v.protectedBy)))); return done("protected", "keep_protected", v.protectedBy); }
  if (v.intent === "action_required") { S.push(sig("actionable_wording", -1, P.actionRequired(String(v.actionableReason)))); return done("actionable", "today_review"); }
  if (v.intent === "conversation") { S.push(sig("conversation", -1, P.conversation)); return done("protected", v.lifecycle === "waiting" ? "waiting" : "today_review", "conversation"); }
  if (v.intent === "security_account") { S.push(sig("security_account", -1, P.securityAccount)); return done("protected", "keep_protected", "security_account"); }
  // 3. LIFECYCLE HOLDS — current/waiting notices are kept, not filed.
  if (v.intent === "status_update" && v.lifecycle !== "stale" && v.lifecycle !== "resolved") {
    S.push(sig(`status_${v.lifecycle}`, -1, P.statusHeld(v.ageDays, v.lifecycle, WINDOWS.statusStaleDays)));
    return done("protected", "keep_protected", `status_${v.lifecycle}`);
  }

  // 3b. Transactional mail is never noise (see transactionalReason). It comes after the guardrails and holds above, so
  // mail that needs the user (a failed payment), a security notice or a current status notice keeps its own destination. Two things are left
  // as they were: filing as a record (the reference lane), and a shipping or status notice the engine has already aged
  // out as stale (a parcel delivered weeks ago), which was designed to clear.
  const agedOut = v.intent === "status_update" && v.lifecycle === "stale";
  const txWhy = proposedLane === "safe_noise" && !agedOut ? transactionalReason(m.subject, m.fromEmail) : null;
  if (txWhy) { S.push(sig("transactional", -1, P.neverAutoMutates(`transactional: ${txWhy}`))); return done("protected", "reference", "record_belongs_in_reference"); }


  // 4. LANE FIT — evidence for/against the proposed lane.
  if (labels.includes("IMPORTANT")) S.push(sig("gmail_important", -1, P.gmailImportant));
  if (labels.includes("STARRED")) S.push(sig("starred", -1, P.starred));
  if (v.relationship === "known") S.push(sig("known_sender", -1, P.knownSender));

  if (proposedLane === "reference") {
    const record = v.intent === "transaction_record" || (v.intent === "status_update" && v.lifecycle === "resolved");
    if (record) S.push(sig("settled_record", 1, v.intent === "transaction_record" ? P.settledRecord : P.acknowledgedOutcome));
    else S.push(sig("not_a_record", -1, P.notARecord(v.intent)));
    if (v.senderType === "service" || v.senderType === "institution") S.push(sig("automated_sender", 1, P.automatedSender(v.senderType)));
    if (labels.includes("CATEGORY_UPDATES") || labels.includes("CATEGORY_PURCHASES")) S.push(sig("gmail_category_updates", 1, P.gmailUpdates));
    if (/^(invoice|receipts?|billing|statements?)[+@]/i.test(m.fromEmail) || /invoice\+statements|receipts\+acct/i.test(m.fromEmail)) S.push(sig("billing_mailbox", 1, P.billingMailbox));
    if (/#\s?[\d-]{4,}|\b[A-Z]\d{6,}\b|order #\d+/i.test(m.subject)) S.push(sig("reference_number", 1, P.referenceNumber));
    if (ctx.senderCount >= 3) S.push(sig("recurring_merchant", 1, P.recurringMerchant(ctx.senderCount)));
    if (v.ageDays >= 7) S.push(sig("aged", 1, P.aged(v.ageDays)));
    // A settled record with strong evidence: IMPORTANT is a signal, not a veto (owner, round 2 #3).
    const opp = S.filter((s) => s.weight === -1);
    if (record && opp.length === 1 && opp[0]!.name === "gmail_important" && S.filter((s) => s.weight === 1).length >= 3) {
      S[S.indexOf(opp[0]!)] = sig("gmail_important_discounted", 0, P.importantDiscounted);
    }
  } else {
    // Records and acknowledged outcomes are never noise — they belong in Reference (deterministic, no AI needed).
    if (v.intent === "transaction_record" || (v.intent === "status_update" && v.lifecycle === "resolved")) {
      S.push(sig("record_not_noise", -1, P.recordNotNoise));
      return done("protected", "reference", "record_belongs_in_reference");
    }
    if (v.intent === "marketing") S.push(sig("marketing_intent", 1, P.marketing));
    if (v.intent === "status_update" && v.lifecycle === "stale") S.push(sig("status_stale", 1, P.statusStale(v.ageDays)));
    if (v.intent === "unknown") S.push(sig("intent_unknown", -1, P.intentUnknown));
    // Release 2026-10-31 (pilot review): bulk mail carries a List-Unsubscribe header. Without one, a message that is not
    // marketing is an account/transactional notice (trial welcome, settings changed, membership terms), and one from a
    // real address in Gmail's Primary tab is personal outreach. Either opposes noise: Review, never auto-archived.
    if (!m.hasListUnsubscribe && (v.intent !== "marketing" || (!m.isFromNoReply && labels.includes("CATEGORY_PERSONAL")))) S.push(sig("no_unsubscribe", -1, P.noUnsubscribe));
    if (v.senderType === "bulk") S.push(sig("bulk_sender", 1, P.bulkSender));
    if (labels.includes("CATEGORY_PROMOTIONS")) S.push(sig("gmail_category_promotions", 1, P.promotions));
    if (labels.includes("CATEGORY_SOCIAL") || labels.includes("CATEGORY_FORUMS")) S.push(sig("gmail_category_social", 1, P.social));
    if (ctx.senderCount >= 10) S.push(sig("recurring_sender", 1, P.recurringSender(ctx.senderCount)));
    else if (ctx.senderCount >= 3) S.push(sig("recurring_sender_low", 0, P.recurringSenderLow(ctx.senderCount)));
    if (v.lifecycle === "stale") S.push(sig("aged", 1, P.agedUnhandled(v.ageDays)));
    if (m.unread && v.ageDays >= 14) S.push(sig("unread_stale", 1, P.unreadStale));
    // Semantic agreement is enough (owner, round 4): bulk sender + marketing intent + no
    // relationship + normal risk → HIGH Safe Noise. Gmail IMPORTANT is a soft negative here only.
    // 2026-09-06: `service` senders count too — many brands mail from hello@/news@ without a List-Unsubscribe
    // header, and older index rows carry no Gmail category; the semantics already exclude records and notices.
    const clearBulkMarketing = (v.senderType === "bulk" || v.senderType === "service") && v.intent === "marketing" && v.relationship === "none" && v.risk === "normal";
    if (clearBulkMarketing) {
      const imp = S.findIndex((s) => s.name === "gmail_important");
      if (imp >= 0) S[imp] = sig("gmail_important_soft", 0, P.importantSoft);
      if (!S.some((s) => s.weight === -1)) { S.push(sig("semantic_agreement", 1, P.semanticAgreement(v.senderType))); return done("high", proposedLane); }
    }
  }

  // 5. CONFIDENCE — unchanged rule: ≥3 independent supports and 0 opposing.
  const supporting = S.filter((s) => s.weight === 1).length;
  const opposing = S.filter((s) => s.weight === -1).length;
  if (opposing === 0 && supporting >= 3 && v.risk !== "uncertain") return done("high", proposedLane);
  return done("uncertain", "review_uncertain");
}

/** Signals whose line has no variable part: name → template key. */
const STATIC: Record<string, keyof typeof P> = {
  conversation: "conversation", security_account: "securityAccount", gmail_important: "gmailImportant", starred: "starred",
  known_sender: "knownSender", gmail_category_updates: "gmailUpdates", billing_mailbox: "billingMailbox", reference_number: "referenceNumber",
  gmail_important_discounted: "importantDiscounted", record_not_noise: "recordNotNoise", marketing_intent: "marketing", intent_unknown: "intentUnknown", no_unsubscribe: "noUnsubscribe",
  bulk_sender: "bulkSender", gmail_category_promotions: "promotions", gmail_category_social: "social", unread_stale: "unreadStale", gmail_important_soft: "importantSoft",
};

/**
 * A stored (English) signal line in the reader's language, for "why" text on cards.
 * Re-reads the variable parts from the English line; anything it does not
 * recognise (e.g. older ledger rows) is returned unchanged. English is a no-op.
 */
export function signalText(s: Signal, language: Language = currentLanguage()): string {
  const d = s.detail;
  if (language === "en") return d;
  const t = dict(language).engine.policy;
  const x = t.signal;
  const word = (map: Record<string, string>, key: string) => map[key] ?? key;
  const n = Number(/\d+/.exec(d)?.[0] ?? 0);
  const fixed = STATIC[s.name];
  if (fixed && d === P[fixed]) return x[fixed] as string;
  const rule = /^Your rule (?:\(([^)]*)\)|pins this sender to (safe noise|reference))( \[family: ([^\]]*)\])?: "([\s\S]*)"$/.exec(d);
  if (s.name === "user_rule" && rule) {
    const scope = rule[4] !== undefined ? x.familyScope(rule[4]) : "";
    return rule[1] !== undefined
      ? x.ruleVerdict(word(t.words.verdict, rule[1].replace(/ /g, "_")), scope, rule[5]!)
      : x.rulePins(word(t.words.lane, rule[2]!.replace(" ", "_")), scope, rule[5]!);
  }
  const action = /^Action required: "([\s\S]*)" — stays with you$/.exec(d);
  if (s.name === "actionable_wording" && action) return x.actionRequired(action[1]!);
  const status = /^Status\/notice (\d+)d old — kept while (\w+) \(stale after (\d+)d\)$/.exec(d);
  if (status) return x.statusHeld(Number(status[1]), word(t.words.lifecycle, status[2]!), Number(status[3]));
  const intent = /^Intent is (\w+),/.exec(d);
  switch (s.name) {
    case "settled_record": return d === P.acknowledgedOutcome ? x.acknowledgedOutcome : x.settledRecord;
    case "not_a_record": return intent ? x.notARecord(word(t.words.intent, intent[1]!)) : d;
    case "automated_sender": return x.automatedSender(word(t.words.senderType, d.split(" ")[0] ?? ""));
    case "semantic_agreement": return x.semanticAgreement(word(t.words.senderType, d.split(" ")[0] ?? ""));
    case "recurring_merchant": return x.recurringMerchant(n);
    case "aged": return d === P.agedUnhandled(n) ? x.agedUnhandled(n) : x.aged(n);
    case "status_stale": return x.statusStale(n);
    case "recurring_sender": return x.recurringSender(n);
    case "recurring_sender_low": return x.recurringSenderLow(n);
  }
  const guard = /^(.*) — never auto-mutates$/.exec(d);
  return guard ? x.neverAutoMutates(guard[1]!) : d;
}
