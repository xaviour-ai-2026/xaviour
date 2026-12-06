/**
 * Verified evidence from message bodies (Phase 3A-C): what one body establishes about the thing a Situation is about,
 * as a closed vocabulary of claims with provenance. Data and readers only; the rules that use it live in
 * src/attention.ts, so authority stays with Xaviour.
 * Content rule: the caller fetches a body just in time and drops it. Raw text is seen only by readBodyDeterministic
 * (here) and, pseudonymized, by the model reader (src/shadow/evidenceModel.ts). What is STORED is a code from a closed
 * list, an ISO date, or a relation between two events ("they name the same reference"). References and amounts found
 * in a body live in memory for one evidence pass and are never stored, not even hashed: a hash of a small space such
 * as an amount or an invoice number can be reversed by enumeration (3A-C review, round 1).
 * A claim is CONFIRMED only when two independent readers agree on it, the predicate is one a body can establish, and
 * the mail is machine mail (trusted for what it says about itself; a rule relating two messages checks for itself that
 * they are about the same thing). Anything else is a CANDIDATE. Claims about who did something (the user initiated a change, the user wrote this
 * message) are never confirmed: a forged message says "you requested this" too.
 */
import { machineKeyOf, senderOrg } from "./consequence.ts";
import type { Sys } from "./system.ts";
import { isAutomatedEvent } from "./trust.ts";
import type { XEvent } from "./types.ts";
import { sha256 } from "./util.ts";

export type EvidencePredicate = "read" | "next_move" | "payment_status" | "action_required" | "initiated_by_user" | "deadline" | "authored_by_reader";
/** Closed vocabularies. `deadline` is an ISO day instead. */
export const PREDICATE_VALUES = {
  /** Always present for a body that was read: carries the relations, the pattern codes and the read stamp. */
  read: ["body_read", "body_unreadable"],
  next_move: ["user", "other", "none", "unknown"],
  payment_status: ["failed", "received", "pending", "refunded", "unknown"],
  action_required: ["yes", "conditional", "no", "unknown"],
  initiated_by_user: ["claimed", "unknown"],
  authored_by_reader: ["likely", "unlikely", "unknown"],
} as const satisfies Record<Exclude<EvidencePredicate, "deadline">, readonly string[]>;
export const PREDICATES: EvidencePredicate[] = ["read", "next_move", "payment_status", "action_required", "initiated_by_user", "deadline", "authored_by_reader"];
/** Predicates a claim may be CONFIRMED on. The rest describe who did something, which a body cannot prove. */
const CONFIRMABLE = new Set<EvidencePredicate>(["next_move", "payment_status", "deadline"]);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const EVENT_ID = /^evt-\d+$/;
const READ_STAMP = /^[\w:.-]{1,40}$/;

export type FactStatus = "CANDIDATE" | "CONFIRMED" | "SUPERSEDED" | "CONFLICTED";
/** Phase 3G: a fact may also come from the subject line of trusted machine mail ("header"). */
export type FactBasis = EvidenceItem["basis"] | "header";
/**
 * Relations between two bodies of the same sending organisation:
 *  - same_payment_reference: each body names exactly ONE reference, the same one, and the same set of amounts. The only
 *    relation strong enough to settle a declined payment (3A-C review, round 2: "names a common reference somewhere"
 *    let a receipt for another invoice settle a decline it merely mentioned).
 *  - same_reference: they share a reference somewhere (also every relation recovered from the first version's hashes).
 *  - same_amount: an identical amount and no reference in common.
 * The weaker two relate entities for traversal; they never settle anything.
 */
export type RelationKind = "same_payment_reference" | "same_reference" | "same_amount";
export interface EvidenceRelation { kind: RelationKind; eventId: string }
/** One claim from one event's body. Stored (restricted derived metadata); the status a rule reads is a reader's. */
export interface EvidenceItem {
  id: string; tenantId: string; eventId: string; kind: "evidence"; derivedBy: "evidence@1"; confidence: number;
  /** The entity the claim is about: a machine key (case, billing account), else the event or thread. */
  subject: string; predicate: EvidencePredicate; value: string;
  /** What each reader said, kept apart so that agreement can be re-checked offline. */
  readings: { deterministic: string | null; model: string | null };
  basis: "both" | "deterministic" | "model";
  claimStatus: "CANDIDATE" | "CONFIRMED";
  sourceIds: string[]; observedAt: string; validFrom?: string;
  /** Which read of the body produced it. A claim from an older read of the same body is never loaded again. */
  readAt: string;
  /** On the "read" marker only: pattern codes, relations to other bodies, and how many times the body has been read. */
  signals?: Signal[]; relations?: EvidenceRelation[]; attempt?: number;
}
/** A claim as a reader presents it to the rules: with a lifecycle status. */
export interface EvidenceFact {
  subject: string; predicate: EvidencePredicate; value: string; status: FactStatus; basis: FactBasis;
  /** Each reader's own answer: a rule that RAISES may act on either one alone. */
  readings: EvidenceItem["readings"];
  sourceIds: string[]; eventId: string; observedAt: string; validFrom?: string;
}
/** Supplies the current evidence for a Situation. Xaviour's rules read it; a reader decides nothing itself. */
export interface EvidenceReader { readonly name: string; factsFor(sys: Sys, situationId: string): EvidenceFact[] }

// ── deterministic body reader (raw text in; codes, a date and in-memory references out) ───────────────────────────
const NEXT_OTHER = /\b(we are|we're|our (team|engineers?|specialists?|service team) (is|are)) (currently |now |still )?(investigating|working on|looking into|reviewing|processing|handling)\b|\bwe will (get back to you|respond|reply|follow up|update you|contact you|be in touch|notify you)\b|\bwe('ll| will) (let you know|keep you (posted|updated|informed))\b|\b(has|have) been (forwarded|escalated|passed|assigned) to\b|\bno (further )?action is (required|needed) (from|on) your (side|part)\b/i;
const NEXT_USER = /\b(awaiting|waiting (for|on)) your (response|reply|confirmation|information|input|approval)\b|\bplease (reply|respond|provide|send|confirm|update|attach|share|let us know|review|complete)\b|\bwe (need|require) (more |additional |further )?(information|details|documents?|a response|your)\b|\b(will be|is going to be) (closed|resolved) (automatically )?(if|unless)\b|\bcan you (please )?(provide|confirm|send|share|tell)\b/i;
const NEXT_NONE = /\b(case|ticket|request|issue) (has been|is now|was) (resolved|closed)\b|\bwe (have|'ve) (resolved|closed) (your|this)\b/i;
// A short gap within one sentence is allowed ("your payment of EUR 49.00 for invoice 7 was declined").
const GAP = String.raw`(?:(?![.!?](?:\s|$))[^\n]){0,60}?`; // up to 60 characters, never across the end of a sentence
const PAY_FAILED = new RegExp(String.raw`\b(payment|charge|transaction)\b${GAP}\b(was|has been|could not be|is) (declined|unsuccessful|failed|rejected|not processed)\b|\bpayment (declined|failed|unsuccessful|rejected)\b|\b(card|charge|transaction) (was |has been )?declined\b|\bunable to (process|charge|collect)\b|\bwe (could ?n[o']t|could not|were unable to) (process|charge|collect)\b`, "i");
const PAY_RECEIVED = new RegExp(String.raw`\b(we('ve| have) )?received your payment\b|\bpayment\b${GAP}\b(was|has been) (received|successful|processed successfully|completed)\b|\bpayment (received|successful)\b|\bthank you for your payment\b`, "i");
const PAY_REFUNDED = /\b(refund (has been |was )?(issued|processed|completed)|we('ve| have) refunded)\b/i;
/**
 * A part payment, or money still owed anywhere in the body: whatever else it says, it does not settle anything. Broad
 * on purpose ("Balance: EUR 0.00" also matches): a false match only keeps a decline in front of the user.
 */
const PAY_PARTIAL = /\b(partial(ly)?|part) (payment|paid)\b|\b(balance|amount|remaining|outstanding) (still )?(due|owed|outstanding|remaining)\b|\b(remaining|unpaid|outstanding) balance\b|\bbalance\s*:|\bstill (owe|due|outstanding|to (be )?pa(y|id))\b|\bremains? (to be paid|unpaid|due|outstanding|open)\b|\b(left|yet) to pay\b|\binstal?ments?\b|\bdeposit\b|\btowards (your |the )?(invoice|balance|bill)\b|\b(overdue|unpaid|past due)\b|\bnot (yet )?(been )?paid\b/i;
const ACT_CONDITIONAL = /\bif (this|it) (was|wasn'?t|was not) (not )?you\b|\bif you (did not|didn'?t|do not|don'?t) (make|request|do|recogni[sz]e|authori[sz]e)\b|\bif you (made|requested|authori[sz]ed) this\b/i;
/** A demand in its own right ("action required", "you must"), as opposed to a polite instruction ("please reset"). */
const ACT_STRONG = /(?<!\bno (further )?)\baction (is )?(required|needed)\b|\byou (must|need to|are required to)\b|\brequired action\b/i;
const ACT_YES = new RegExp(`${ACT_STRONG.source}|\\bplease (update|verify|review|confirm|reset|change|pay|renew|migrate|upgrade|take action)\\b|\\bupdate your (payment|card|billing)`, "i");
const ACT_NO = /\bno (further )?action (is )?(required|needed)\b/i;
const INITIATED = /\byou (recently )?(requested|changed|updated|signed in|logged in|added|removed|turned (on|off)|enabled|disabled|made)\b/i;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
/** A date with its year stated: ISO, "31 October 2026", "October 31, 2026", "Thu, 8 Oct 2026". */
const DATES: [RegExp, (m: RegExpMatchArray) => [number, number, number]][] = [
  [/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m) => [+m[1]!, +m[2]! - 1, +m[3]!]],
  [new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? ${MONTH}\\.?,? (\\d{4})\\b`, "gi"), (m) => [+m[3]!, MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase()), +m[1]!]],
  [new RegExp(`\\b${MONTH}\\.? (\\d{1,2})(?:st|nd|rd|th)?,? (\\d{4})\\b`, "gi"), (m) => [+m[3]!, MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase()), +m[2]!]],
];
/** A date counts as a deadline only right after a deadline word: footers and invoice dates are not deadlines. */
// "on" and "from" are not deadline words: on the first real read they picked up a message's own date.
const DEADLINE_WORD = /\b(by|before|on or before|until|no later than|beginning|starting|effective|deadline|due( date)?|expires?|expiring|ends?|deprecat\w*|retir\w*|end of (life|support)|scheduled for)\b[^.\n]{0,40}$/i;
const REFERENCE = /\b(invoice|inv|bill|statement|order|transaction|case|ticket|request)\s*(number|no\.?|#|id)?\s*[:#]?\s*([A-Z0-9][A-Z0-9-]{3,})/gi;
const AMOUNT = /(€|\$|£|\bEUR|\bUSD|\bGBP)\s?(\d{1,3}(?:[,.]\d{3})*(?:[.,]\d{2})?)\b|\b(\d{1,3}(?:[,.]\d{3})*[.,]\d{2})\s?(€|EUR\b|USD\b|GBP\b)/g;

/** Content-free names of the deterministic pattern groups. Stored so a rule change can be re-evaluated without the body. */
export const SIGNALS = ["next_other", "next_user", "next_none", "pay_failed", "pay_received", "pay_refunded", "pay_partial", "act_conditional", "act_yes", "act_no", "initiated", "deadline_anchored"] as const;
export type Signal = (typeof SIGNALS)[number];
const one = (pairs: [string, RegExp][], text: string): string | null => {
  const hits = pairs.filter(([, re]) => re.test(text)).map(([v]) => v);
  return hits.length === 0 ? null : hits.length === 1 ? hits[0]! : "unknown"; // two readings in one body: ambiguous
};
const keyHash = (tenantId: string, value: string) => sha256(`${tenantId}|subject|${value}`).slice(0, 16);
function normaliseAmount(currency: string, num: string): string {
  const cur = ({ "€": "EUR", "$": "USD", "£": "GBP" } as Record<string, string>)[currency] ?? currency.toUpperCase();
  const digits = num.replace(/[.,](?=\d{3}\b)/g, "").replace(",", ".");
  return `${cur} ${Number(digits).toFixed(2)}`;
}

/** References and amounts of ONE body: held by the evidence pass while it relates bodies, then dropped. Never stored. */
export interface BodyRefs { references: string[]; amounts: string[] }
export interface DeterministicReading { signals: Signal[]; read: "body_read"; next_move: string | null; payment_status: string | null; action_required: string | null; initiated_by_user: string | null; deadline: string | null; authored_by_reader: null; refs: BodyRefs }

/** The deterministic reader. The raw body stays inside this function: codes, a date and in-memory references come out. */
export function readBodyDeterministic(raw: string, ctx: { occurredAt: string }): DeterministicReading {
  const text = raw.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ");
  // "If this wasn't you, please reset" is conditional. A strong demand ("action required", "you must") next to such a
  // clause is ambiguous instead: a footer must not silence a demand (3A-C review, round 1).
  const cond = ACT_CONDITIONAL.test(text);
  const act = cond && ACT_STRONG.test(text) ? "unknown" : cond ? "conditional" : ACT_YES.test(text) ? "yes" : ACT_NO.test(text) ? "no" : null;
  const from = Date.parse(ctx.occurredAt.slice(0, 10));
  const deadlines: number[] = [];
  for (const [re, parts] of DATES) for (const m of text.matchAll(re)) {
    const [y, mo, d] = parts(m);
    if (mo < 0 || mo > 11 || d < 1 || d > 31) continue;
    const t = Date.UTC(y, mo, d);
    if (new Date(t).getUTCDate() !== d || Number.isNaN(from) || t < from) continue; // not a date, or already past
    if (DEADLINE_WORD.test(text.slice(Math.max(0, m.index! - 60), m.index!))) deadlines.push(t);
  }
  const references = [...new Set([...text.matchAll(REFERENCE)].map((m) => m[3]!.toUpperCase()).filter((r) => /\d{3,}/.test(r)))].slice(0, 8);
  const amounts = [...new Set([...text.matchAll(AMOUNT)].map((m) => (m[1] ? normaliseAmount(m[1], m[2]!) : normaliseAmount(m[4]!, m[3]!))))].slice(0, 8);
  const partial = PAY_PARTIAL.test(text);
  const signals: Signal[] = ([["next_other", NEXT_OTHER], ["next_user", NEXT_USER], ["next_none", NEXT_NONE], ["pay_failed", PAY_FAILED], ["pay_received", PAY_RECEIVED], ["pay_refunded", PAY_REFUNDED],
    ["pay_partial", PAY_PARTIAL], ["act_conditional", ACT_CONDITIONAL], ["act_yes", ACT_YES], ["act_no", ACT_NO], ["initiated", INITIATED]] as [Signal, RegExp][]).filter(([, re]) => re.test(text)).map(([s]) => s);
  if (deadlines.length) signals.push("deadline_anchored");
  const pay = one([["failed", PAY_FAILED], ["received", PAY_RECEIVED], ["refunded", PAY_REFUNDED]], text);
  return {
    signals,
    read: "body_read",
    next_move: one([["other", NEXT_OTHER], ["user", NEXT_USER], ["none", NEXT_NONE]], text),
    payment_status: partial ? "unknown" : pay, // a part payment or money still owed: never a settlement, whatever else matched
    action_required: act,
    initiated_by_user: INITIATED.test(text) ? "claimed" : null,
    deadline: deadlines.length ? new Date(Math.min(...deadlines)).toISOString().slice(0, 10) : null,
    authored_by_reader: null, // authorship is not decided by wording
    refs: { references, amounts },
  };
}

/** The model reader's answer: one value per predicate from the closed lists, or null. Validated by its parser. */
export type ModelEvidence = { [P in Exclude<EvidencePredicate, "read">]: string | null };

/**
 * What the claims are about: a machine key that names an entity (a case, a billing account), else the event or
 * thread. Stored as "<sending organisation>|<kind>:<hash>". The key is built from the subject line, which is stored
 * anyway, so the hash hides nothing new; it only keeps a case or account number from being repeated in the evidence.
 */
export function subjectOf(sys: Sys, e: XEvent): string {
  const h = (v: string) => keyHash(e.tenantId, v);
  if (isAutomatedEvent(sys.graph, e)) {
    const k = machineKeyOf(e.meta.author, e.meta.title);
    const org = senderOrg(e.meta.author);
    return k && (k.kind === "ref" || k.kind === "billing") ? `${org}|${k.kind}:${h(k.key)}` : `${org}|event:${h(e.providerRef.objectId)}`;
  }
  return `thread:${h(e.providerRef.containerId)}`;
}
export const orgOfSubject = (subject: string): string => (subject.startsWith("thread:") ? "" : subject.split("|")[0]!);

/**
 * Machine mail is trusted for what it says about itself. The subject is derived from the same sender, so this is a
 * statement about the CLAIM, not proof of anything outside it: a rule that relates two messages must check for itself
 * that they are about the same subject (3A-C review, round 1).
 */
function trusted(sys: Sys, e: XEvent): boolean { return isAutomatedEvent(sys.graph, e); }

/** Both readers' answers to one claim per predicate. Disagreement is kept as "unknown" (a date: the earlier one, unconfirmed). */
export function combineEvidence(sys: Sys, e: XEvent, det: DeterministicReading, model: ModelEvidence | null, read: { readAt: string; attempt: number }): EvidenceItem[] {
  const subject = subjectOf(sys, e);
  const out: EvidenceItem[] = [];
  // The read marker: always present for a read body. Its model reading says only whether the model answered at all,
  // so a body whose model reading failed can be told apart from one the model had nothing to say about.
  out.push({
    id: `evidence:${e.id}:read`, tenantId: e.tenantId, eventId: e.id, kind: "evidence", derivedBy: "evidence@1", confidence: 0.5,
    subject, predicate: "read", value: "body_read", readings: { deterministic: "body_read", model: model ? "answered" : null }, basis: "deterministic",
    claimStatus: "CANDIDATE", sourceIds: [e.id], observedAt: e.occurredAt, readAt: read.readAt, signals: [...det.signals], relations: [], attempt: read.attempt,
  });
  for (const p of PREDICATES) {
    if (p === "read") continue;
    const d = det[p] ?? null; const m = model?.[p] ?? null;
    if (d === null && m === null) continue;
    let value: string; let basis: EvidenceItem["basis"];
    if (d !== null && m !== null) {
      basis = "both";
      value = d === m ? d : p === "deadline" ? [d, m].sort()[0]! : "unknown";
    } else { basis = d !== null ? "deterministic" : "model"; value = (d ?? m)!; }
    const confirmed = d !== null && d === m && CONFIRMABLE.has(p) && value !== "unknown" && trusted(sys, e);
    out.push({
      id: `evidence:${e.id}:${p}`, tenantId: e.tenantId, eventId: e.id, kind: "evidence", derivedBy: "evidence@1",
      confidence: confirmed ? 0.9 : basis === "both" ? 0.6 : 0.5,
      subject, predicate: p, value, readings: { deterministic: d, model: m }, basis,
      claimStatus: confirmed ? "CONFIRMED" : "CANDIDATE",
      sourceIds: [e.id], observedAt: e.occurredAt, readAt: read.readAt, ...(p === "deadline" && ISO_DAY.test(value) ? { validFrom: value } : {}),
    });
  }
  return out;
}

/**
 * Relations between the bodies read in ONE evidence pass, computed from their in-memory references and then the
 * references are dropped. Only bodies of the same sending organisation are related (another organisation is a veto).
 * "same_reference": they name an identical invoice, order or case reference. "same_amount": an identical amount and
 * nothing else in common; it relates entities for traversal, and it never settles anything.
 */
export function relateBodies(reads: { eventId: string; subject: string; refs: BodyRefs }[]): Map<string, EvidenceRelation[]> {
  const out = new Map<string, EvidenceRelation[]>();
  const add = (a: string, r: EvidenceRelation) => out.set(a, [...(out.get(a) ?? []), r]);
  const sameSet = (x: string[], y: string[]) => x.length === y.length && x.every((v) => y.includes(v));
  for (let i = 0; i < reads.length; i++) for (let j = i + 1; j < reads.length; j++) {
    const a = reads[i]!, b = reads[j]!;
    const org = orgOfSubject(a.subject);
    if (!org || org !== orgOfSubject(b.subject) || a.eventId === b.eventId) continue;
    const ra = a.refs.references, rb = b.refs.references;
    const kind: RelationKind | null = ra.length === 1 && rb.length === 1 && ra[0] === rb[0] && sameSet(a.refs.amounts, b.refs.amounts) ? "same_payment_reference"
      : ra.some((r) => rb.includes(r)) ? "same_reference"
      : a.refs.amounts.some((x) => b.refs.amounts.includes(x)) ? "same_amount" : null;
    if (!kind) continue;
    add(a.eventId, { kind, eventId: b.eventId }); add(b.eventId, { kind, eventId: a.eventId });
  }
  return out;
}

/** The read marker of a body that could not be fetched: no claim, only the attempt count, so retries are bounded. */
export function unreadableMarker(sys: Sys, e: XEvent, read: { readAt: string; attempt: number }): EvidenceItem {
  return { id: `evidence:${e.id}:read`, tenantId: e.tenantId, eventId: e.id, kind: "evidence", derivedBy: "evidence@1", confidence: 0.5, subject: subjectOf(sys, e), predicate: "read", value: "body_unreadable",
    readings: { deterministic: null, model: null }, basis: "deterministic", claimStatus: "CANDIDATE", sourceIds: [e.id], observedAt: e.occurredAt, readAt: read.readAt, signals: [], relations: [], attempt: read.attempt };
}

/** Shape check for a stored claim: closed vocabulary, ISO day, event ids, codes. A row that fails is ignored, never trusted. */
export function validEvidence(x: unknown): x is EvidenceItem {
  const i = x as EvidenceItem & { refs?: unknown };
  if (!i || i.kind !== "evidence" || typeof i.eventId !== "string" || !EVENT_ID.test(i.eventId) || typeof i.subject !== "string" || !PREDICATES.includes(i.predicate)) return false;
  if (i.refs !== undefined) return false; // the reversible hashes of the first version are not evidence any more
  const vocab = i.predicate === "deadline" ? null : (PREDICATE_VALUES[i.predicate] as readonly string[]);
  if (vocab ? !vocab.includes(i.value) : !ISO_DAY.test(i.value)) return false;
  if (typeof i.readAt !== "string" || !READ_STAMP.test(i.readAt)) return false;
  if (i.signals !== undefined && !(Array.isArray(i.signals) && i.signals.every((s) => (SIGNALS as readonly string[]).includes(s)))) return false;
  if (i.relations !== undefined && !(Array.isArray(i.relations) && i.relations.every((r) => r && (r.kind === "same_payment_reference" || r.kind === "same_reference" || r.kind === "same_amount") && typeof r.eventId === "string" && EVENT_ID.test(r.eventId)))) return false;
  if (i.predicate === "read" && !(i.readings?.model === null || i.readings?.model === "answered")) return false;
  if (i.attempt !== undefined && !(Number.isInteger(i.attempt) && i.attempt >= 1 && i.attempt <= 10)) return false;
  return i.claimStatus === "CANDIDATE" || i.claimStatus === "CONFIRMED";
}

/** The read marker of an event's newest read: its relations, signals and attempt count. */
export const readMarkerOf = (sys: Sys, eventId: string): EvidenceItem | undefined => (sys.evidence.get(eventId) ?? []).find((c) => c.predicate === "read");

/**
 * The reader Xaviour uses today (and Arm A of the verified-state A/B): within one Situation, the claim from the newest
 * event wins per subject and predicate; older ones are marked SUPERSEDED. No cross-Situation entities, no conflicts,
 * no withdrawal handling. A newer CANDIDATE hides an older CONFIRMED, which can only block a lowering.
 */
/** Subject lead-ins that make a date in a subject the timing of an obligation or event, not a message date. */
const SUBJECT_DEADLINE_RE = /\b(deprecat\w*|retir\w*|end[- ]of[- ](life|support|sale)|ends?|expir\w*|due|before|until|no later than|starting|starts|begins?|beginning|effective|scheduled for|at ga on)\b/i; // bare "on"/"by" read a message date as a deadline (security review 3G)
const MONTH_NAMES = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const SUBJECT_DATES: [RegExp, (m: RegExpMatchArray) => [number | null, number, number]][] = [
  [/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m) => [+m[1]!, +m[2]! - 1, +m[3]!]],
  [new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? ${MONTH_NAMES}\\.?,?(?: (\\d{4}))?\\b`, "gi"), (m) => [m[3] ? +m[3] : null, MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase()), +m[1]!]],
  [new RegExp(`\\b${MONTH_NAMES}\\.? (\\d{1,2})(?:st|nd|rd|th)?,?(?: (\\d{4}))?\\b`, "gi"), (m) => [m[3] ? +m[3] : null, MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase()), +m[2]!]],
];
/**
 * Phase 3G: the timing a trusted machine subject states, as an ISO day, or null. An explicit date right after a timing
 * word ("deprecating on October 31, 2026", "retirement ... beginning 14 Dec 2026", "billing starts at GA on Jan 4, 2027"),
 * or "today"/"tomorrow" for an event reminder. A date without a year is the next such day on or after the message
 * (deterministic, day precision only, never a time). A subject with no timing word yields nothing.
 */
export function subjectDeadline(subject: string, occurredAt: string): string | null {
  const text = subject.replace(/[‘’]/g, "'").replace(/\s+/g, " ");
  const from = Date.parse(occurredAt.slice(0, 10));
  if (Number.isNaN(from)) return null;
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  if (/\b(is )?(starting|starts|begins|beginning|kicks off) tomorrow\b/i.test(text)) return day(from + 86_400_000);
  if (/\b(is )?(starting|starts|begins|beginning|kicks off) (today|tonight)\b/i.test(text)) return day(from);
  const found: number[] = [];
  for (const [re, parts] of SUBJECT_DATES) for (const m of text.matchAll(re)) {
    const [y0, mo, d] = parts(m);
    if (mo < 0 || mo > 11 || d < 1 || d > 31) continue;
    if (!SUBJECT_DEADLINE_RE.test(text.slice(Math.max(0, m.index! - 40), m.index!))) continue;
    let t: number;
    if (y0 !== null) t = Date.UTC(y0, mo, d);
    else { const y = new Date(from).getUTCFullYear(); t = Date.UTC(y, mo, d); if (t < from) t = Date.UTC(y + 1, mo, d); }
    if (new Date(t).getUTCDate() !== d || t < from) continue;
    found.push(t);
  }
  return found.length ? day(Math.min(...found)) : null;
}
const TIMING_FAMILIES = new Set(["deprecation", "action_required", "action_advised", "suspension_risk", "account_past_due", "payment_failure", "event_reminder", "booking_change"]);

export const latestInSituation: EvidenceReader = {
  name: "latest-in-situation",
  factsFor(sys, situationId) {
    const events = sys.correlator.eventsOf(situationId);
    // Phase 3G header facts: the subject's stated timing on a trusted machine notice of a timing family.
    const header: EvidenceFact[] = events.flatMap((e) => {
      if (!isAutomatedEvent(sys.graph, e)) return [];
      const families = (sys.items.get(e.id)?.items ?? []).flatMap((i) => (i.kind === "notice" ? i.families : []));
      if (!families.some((f) => TIMING_FAMILIES.has(f))) return [];
      const value = subjectDeadline(e.meta.title, e.occurredAt);
      return value ? [{ subject: subjectOf(sys, e), predicate: "deadline" as const, value, status: "CONFIRMED" as const, basis: "header" as const, readings: { deterministic: value, model: null }, sourceIds: [e.id], eventId: e.id, observedAt: e.occurredAt, validFrom: value }] : [];
    });
    const claims = events.flatMap((e) => sys.evidence.get(e.id) ?? []);
    const newest = new Map<string, string>();
    for (const c of claims) { const k = `${c.subject}|${c.predicate}`; const cur = newest.get(k); if (!cur || c.observedAt > cur) newest.set(k, c.observedAt); }
    // Security review 3G: a later CONFIRMED body date for the same thing ("extended to ...") supersedes the subject's date.
    for (const h of header) {
      const later = claims.some((c) => c.subject === h.subject && c.predicate === "deadline" && c.claimStatus === "CONFIRMED" && c.observedAt === newest.get(`${c.subject}|deadline`) && c.observedAt > h.observedAt && c.value !== h.value);
      if (later) h.status = "SUPERSEDED";
    }
    const body: EvidenceFact[] = claims.map((c) => ({
      subject: c.subject, predicate: c.predicate, value: c.value, basis: c.basis, readings: c.readings, sourceIds: c.sourceIds, eventId: c.eventId, observedAt: c.observedAt, validFrom: c.validFrom,
      status: c.observedAt === newest.get(`${c.subject}|${c.predicate}`) ? c.claimStatus : "SUPERSEDED",
    }));
    // A header date and a body date for the same notice that disagree: both stay uncertain (CONFLICTED).
    const out = [...header, ...body];
    // Only a date both body readers agreed on can contradict the subject; a single reader's candidate does not.
    for (const h of header) for (const b of body) if (b.eventId === h.eventId && b.predicate === "deadline" && b.value !== h.value && b.status === "CONFIRMED") { h.status = "CONFLICTED"; b.status = "CONFLICTED"; }
    return out;
  },
};
export const readerOf = (sys: Sys): EvidenceReader => sys.evidenceReader ?? latestInSituation;
