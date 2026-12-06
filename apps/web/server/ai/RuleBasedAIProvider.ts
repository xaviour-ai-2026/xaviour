/**
 * Deterministic rule engine implementing AIProvider — no LLM calls this phase.
 * Works ONLY on pseudonymized text (names are PERSON_n, digit runs are [NUM]);
 * numeric extraction (OTP codes, flight numbers) happens upstream in the
 * pipeline before scrubbing, and arrives here via nothing — rules only need
 * keywords and structure. Confidence values are honest heuristic scores.
 */
import type { AIProvider } from "./AIProvider";
import { COMMERCIAL_RE } from "../pipeline/semantics";
import { tr } from "../i18n/context";
import type {
  ClassifiedMessage,
  MessageCategory,
  PseudonymizedMessage,
} from "../types";

const OTP_RE = /\b(one[- ]?time|verification|security)\s+(code|password)|\botp\b|\bcode is\b|\byour code\b|\bauthentication code\b/i;
/**
 * Account-security EVENT (2026-09-07): something already happened to the account and acting late is
 * the risk. Distinct from OTP, which is a code to use now — OTP is tested first so a code-bearing
 * mail never lands here. Deliberately narrow: sign-in, password/recovery, device, token/permission.
 */
const SECURITY_EVENT_RE = /\b(security alert|new (sign[- ]?in|login|device)|signed in (from|on)|sign[- ]?in (from|attempt|detected)|suspicious (activity|sign[- ]?in)|password (was |has been )?(changed|reset|updated)|recovery (email|phone) (was |has been )?(added|changed|updated)|passkey (added|created)|(personal access token|api key|ssh key) (was |has been )?(added|created|regenerated)|granted (access|permission)|permissions? (were|have been|was) (changed|granted|updated)|account (was )?recovered)\b/i;
/** Parcel progress from a carrier/merchant: dispatched → out for delivery → delivered. */
const DELIVERY_RE = /\b(out for delivery|on (its|the) way|has shipped|been (shipped|dispatched)|dispatch(ed)? (notification|confirmation)?|delivery (today|tomorrow|update|notification)|arriving (today|tomorrow)|ready (for|to) (collect|collection|pick ?up)|(parcel|package|order|item) (is|has been|was) (delivered|shipped|dispatched|collected)|we (will |have |\u2019ve |'ve )?deliver(ed)?\b|ready for delivery|track(ing)? (your|number))\b/i;
const FLIGHT_RE = /\b(flight|boarding pass|itinerary|e-?ticket|check[- ]?in (is )?open|departure)\b/i;
const RESERVATION_RE = /\b(reservation|booking (confirmed|confirmation|reference|ref|number|id)|your (booking|stay|table)|confirmation number|travel date)\b/i;
/**
 * Transport tickets (2026-09-11): "Aircoach ticket for Sat 12th Sep", "Your train e-ticket". A ticket is a
 * reservation when the mail or the sender's domain carries a transport cue; a support/helpdesk ticket
 * never is. The domain cue matters because attachment-only tickets have almost no body text.
 */
const TICKET_RE = /\b(e-?)?tickets?\b/i;
const TRANSPORT_CUE_RE = /(coach|bus|train|rail|ferry|tram|airline|airways|journey|travel|depart|passenger|seat)/i;
const SUPPORT_TICKET_RE = /\b(support|help ?desk|service|case|issue|incident) ticket\b|\bticket (number|no\.?|id|ref(erence)?|#)/i;
const isTransportTicket = (text: string, fromDomain: string) =>
  TICKET_RE.test(text) && !SUPPORT_TICKET_RE.test(text) && TRANSPORT_CUE_RE.test(`${fromDomain} ${text}`);
const PROMO_RE = /\b(sale|% off|discount|deal|offer ends|limited time|black friday|voucher|promo)\b/i;
const RECEIPT_RE = /\b(receipt|invoice|order (confirmed|confirmation|shipped)|payment (received|confirmation)|statement)\b/i;
const QUESTION_RE = /\?|\b(could you|can you|would you|please (send|confirm|review|let me know)|what do you think|are you (free|available)|wdyt)\b/i;
const DEADLINE_RE = /\b(by (monday|tuesday|wednesday|thursday|friday|tomorrow|eod|end of (day|week))|deadline|urgent|asap)\b/i;

/**
 * Does this subject look like a proactive event worth reading the body for? The working set decides
 * which bodies to fetch from METADATA alone, and the index classifier files security alerts and parcel
 * updates as plain "notification" — without this they would never reach the classifier and could never
 * become signals. Exported so the selection reuses this vocabulary instead of growing a second one.
 * Read-only: it selects what to look at, and changes no category, no lane and no Tidy decision.
 */
export function looksProactive(subject: string): boolean {
  return SECURITY_EVENT_RE.test(subject) || DELIVERY_RE.test(subject);
}

/** Category + confidence + reasons for one message. Pure function of input. */
function classifyOne(m: PseudonymizedMessage): ClassifiedMessage {
  const text = `${m.subject}\n${m.bodyText}`;
  const reasons: string[] = [];
  let category: MessageCategory = "other";
  let confidence = 50;
  const extracted: Record<string, string> = {};
  // Reasons are user-facing ("Why it's here"); extracted.* values stay English keys for downstream logic.
  const t = tr().snapshot.rules;

  if (m.isSentByMe) {
    // Sent mail is only used upstream for waiting detection.
    return { messageId: m.id, category: "other", confidence: 100, reasons: [t.sentByUser], extracted };
  }

  if (OTP_RE.test(text)) {
    category = "signal_otp";
    confidence = 95;
    reasons.push(t.otp);
  } else if (SECURITY_EVENT_RE.test(text)) {
    category = "signal_security";
    confidence = 90;
    reasons.push(t.security);
    extracted.securityEvent = /password|passkey/i.test(text) ? "password"
      : /recovery/i.test(text) ? "recovery"
      : /token|api key|ssh key|permission|granted access/i.test(text) ? "permission"
      : /device/i.test(text) ? "device"
      : /sign[- ]?in|login|signed in|recovered/i.test(text) ? "sign_in" : "other";
  } else if (DELIVERY_RE.test(text) && (m.isFromNoReply || m.hasListUnsubscribe)) {
    category = "signal_delivery";
    confidence = 80;
    reasons.push(t.delivery);
  } else if (FLIGHT_RE.test(text) && m.isFromNoReply) {
    category = "signal_flight";
    confidence = 85;
    reasons.push(t.flight);
  } else if ((RESERVATION_RE.test(text) || isTransportTicket(text, m.fromDomain)) && m.isFromNoReply) {
    category = "signal_reservation";
    confidence = 80;
    if (isTransportTicket(text, m.fromDomain)) extracted.transport = "ticket";
    reasons.push(extracted.transport ? t.ticket : t.booking);
  } else if (COMMERCIAL_RE.test(m.subject) && !PROMO_RE.test(m.subject) && !QUESTION_RE.test(m.subject)) {
    // Renewal / upcoming charge / deadline / price change: a decision with a cost — surfaced, never tidied.
    category = "signal_renewal";
    confidence = 80;
    reasons.push(t.renewal);
    extracted.commercial = m.subject.match(COMMERCIAL_RE)?.[0] ?? "renewal";
  } else if (m.hasListUnsubscribe && PROMO_RE.test(text)) {
    category = "promo";
    confidence = 90;
    reasons.push(t.promo);
  } else if (m.hasListUnsubscribe) {
    category = "newsletter";
    confidence = 85;
    reasons.push(t.newsletter);
  } else if (m.isFromNoReply && RECEIPT_RE.test(text)) {
    category = "notification";
    confidence = 85;
    reasons.push(t.receipt);
  } else if (m.isFromNoReply) {
    category = "notification";
    confidence = 65;
    reasons.push(t.automated);
  } else if (QUESTION_RE.test(text)) {
    // Human sender asking something.
    const urgent = DEADLINE_RE.test(text);
    category = urgent || m.subject.length > 0 ? "decision" : "review";
    confidence = urgent ? 80 : 65;
    reasons.push(t.question);
    if (urgent) reasons.push(t.deadline);
    extracted.urgency = urgent ? "Needs a reply today" : "When you have a moment";
  } else {
    category = "personal";
    confidence = 60;
    reasons.push(t.personal);
  }

  // Low-confidence human asks fall to Review — the honest "not sure" bucket.
  if (category === "decision" && confidence < 70) category = "review";

  return { messageId: m.id, category, confidence, reasons, extracted };
}

export class RuleBasedAIProvider implements AIProvider {
  async classify(messages: PseudonymizedMessage[]): Promise<ClassifiedMessage[]> {
    return messages.map(classifyOne);
  }

  /** Keyword lookup over the provided (pseudonymized) context summary. */
  async answer(question: string, context: string): Promise<string> {
    const q = question.toLowerCase();
    const lines = context.split("\n").filter(Boolean);
    const words = q.split(/\W+/).filter((w) => w.length > 3);
    const hits = lines.filter((l) => words.some((w) => l.toLowerCase().includes(w)));
    if (hits.length > 0) {
      return tr().snapshot.rules.answerHits(hits.slice(0, 3).join(" · "));
    }
    return tr().snapshot.rules.answerNone;
  }
}
