/**
 * Semantic model — ONE small vocabulary that describes any email
 * (owner, 2026-08-15, "simplify before more calibration"):
 *   senderType · sector · intent · relationship · lifecycle · risk
 * Gmail labels, sender/domain, thread + Sent history, read state, age,
 * List-Unsubscribe… are SIGNALS that feed these dimensions — never truth.
 * The policy mapper (policy.ts) turns a SemanticView into a destination;
 * this file only *understands*. Pure: no I/O.
 *
 * Consolidation note: the former one-off regex families (receipt, promo,
 * incident, policy, onboarding, trial-ended, upcoming-order, application,
 * price-change, transaction…) collapse into `intent` + `lifecycle`; the
 * protected families collapse into `sector` + `risk`. Sender-specific
 * behaviour lives in decision memory (preferences.ts), never here.
 */
import type { MessageMetadata } from "../google/gmail";
import type { SenderProfile } from "./senderProfiles";
import { classifyAutomated } from "../../../../vnext/src/consequence.ts";

/** vNext notice families that are never noise, whatever Gmail's category says (one rule set for both engines; audit 2026-10-31). */
const NEVER_NOISE = new Set(["payment_failure", "account_past_due", "suspension_risk", "security_violation", "account_control_change"]);

export type SenderType = "person" | "institution" | "service" | "bulk" | "unknown";
export type Sector = "finance" | "government_legal" | "health" | "travel" | "housing" | "commerce" | "technology" | "general" | "unknown";
export type Intent = "conversation" | "action_required" | "transaction_record" | "security_account" | "marketing" | "status_update" | "unknown";
export type Relationship = "active" | "known" | "none";
export type Lifecycle = "current" | "waiting" | "resolved" | "stale";
export type Risk = "normal" | "protected" | "uncertain";

export interface Signal {
  name: string;
  /** +1 supports the proposed lane, -1 opposes, 0 informational. */
  weight: 1 | -1 | 0;
  detail: string;
}

export interface SemanticView {
  senderType: SenderType;
  sector: Sector;
  intent: Intent;
  relationship: Relationship;
  lifecycle: Lifecycle;
  risk: Risk;
  ageDays: number;
  /** Why each dimension was chosen — the explanation trail. */
  evidence: string[];
  /** Guardrail hit that forces `risk: protected` (finance sender, OTP, your thread…). */
  protectedBy?: string;
  /** Actionable wording that was matched (for actionables.ts families). */
  actionableReason?: string;
}

export interface SemanticContext {
  /** Threads the user has sent into. */
  myThreads: Set<string>;
  /** Domains the user has written to. */
  sentToDomains: Set<string>;
  /** Archive-wide count of mails from this sender. */
  senderCount: number;
  /** Cached sender profile (senderProfiles.ts) — optional so decide() stays pure in tests. */
  profile?: SenderProfile;
  /** td76: billingKey()s with a recent payment-problem notice — their bills and orders are not settled records. */
  billingIssueSenders?: Set<string>;
}

// ── Sector (protected sectors double as the safety guardrail) ────────────
const SECTOR: { sector: Sector; protected: boolean; sender: RegExp; subject: RegExp }[] = [
  { sector: "finance", protected: true, sender: /(bank|santander|revolut|wise\.com|n26|bunq|\baib\b|\bboi\b|ptsb|westpac|\banz\b|\basb\b|kiwibank|banorte|inbursa|\bnu\b|coinbase|binance|kraken|paypal|visa|mastercard|amex|klarna|humm|insur|allianz|axa|vhi|laya)/i, subject: /\b(statement|iban|transfer|loan|mortgage|credit card|debit|balance due|payment due|dispute|chargeback|refund|payout|tax return|payslip|salary|pension|overdraft|credit limit|approved)\b/i },
  { sector: "government_legal", protected: true, sender: /(gov\.|revenue|welfare|immigration|garda|solicitor|legal|law\b|court|embassy|consul|\bsat\.gob|hacienda|\bird\.govt)/i, subject: /\b(visa|permit|residence|immigration|legal|contract|court|summons|tax (notice|assessment)|penalty|fine)\b/i },
  { sector: "health", protected: true, sender: /(hse\.ie|clinic|doctor|pharma|medic|dental|hospital|health|chiro|physio|osteo|therap|dermat|optic|vision ?express|practicehub|cliniko|jane\.app|\bgp\b)/i, subject: /\b(appointment|prescription|test results?|diagnos|referral|vaccin|medical|clinic)\b/i },
  { sector: "housing", protected: true, sender: /(occu|savills|daft|estate|property|landlord|letting|management ?co)/i, subject: /\b(rent|lease|tenanc|deposit|maintenance request|inspection|notice to quit|eviction)\b/i },
  { sector: "travel", protected: true, sender: /(klm|ryanair|iberia|aerlingus|lufthansa|britishairways|ba\.com|easyjet|vueling|airnz|jetstar|qantas|norwegian|airbnb|booking\.com|expedia|hotels?\.|hostel|trainline|irishrail|scotrail|eurostar|renfe|amadeus|sabre|travelport|aircoach|flysas|\bsas\b|bobw|citizenm|premier ?inn|travelodge|ibis|justride|leap ?card|dublinbus|luas|transportforireland|nsb|vy\.no|flixbus|omio|getyourguide|viator)/i, subject: /\b(flight|itinerary|boarding|baggage|booking|reservation|check[- ]?in|e-?ticket|emd|hotel|stay|trip|journey|fare|top[- ]?up)\b/i },
  { sector: "technology", protected: false, sender: /(github|microsoft|google|apple|aws|amazon\.com|atlassian|openai|anthropic|vercel|cloudflare|slack|notion|figma|runpod|kilocode|ifttt|medium\.com|linear\.app)/i, subject: /\b(api|token|deploy|repository|workspace|sdk|incident|outage|downtime)\b/i },
  { sector: "commerce", protected: false, sender: /(shop|store|order|retail|ikea|amazon|zara|nike|adidas|drsquatch|lumin|emma-sleep|cadbury|virginmedia|electricireland|jobs\.ie|eventbrite|flicket|glovo|deliveroo|justeat|domino)/i, subject: /\b(order|shipped|delivery|discount|sale|voucher|% ?off)\b/i },
];

// ── Intent ────────────────────────────────────────────────────────────────
export const ACTIONABLE_RE = /\b(action required|past due|overdue|payment (failed|declined|unsuccessful|overdue|issue|problem)|card (was )?declined|unpaid|final (notice|reminder)|due (in \d+ days?|today|tomorrow)|due to be paid|\d+ days? left|back up (your )?(data|account)|will be (suspended|interrupted|deleted|cancelled)|update your (payment|billing|card)( method| details| information)?|payment (update|details|information) (is )?(needed|required)|payment method|billing (issue|problem)|don'?t lose (your )?[a-z ]*(premium|subscription|access)|payment [^.]{0,40}(was )?(unsuccessful|failed|declined)|(certification|token|licen[cs]e|account|subscription|domain)[^.]{0,30}expires? on|is about to expire|deletion notice|being deleted|action advised)\b/i;
/** Account/security mail: codes, sign-in alerts, password/passkey/identity events — one generic family. */
const SECURITY_RE = /\b(one[- ]?time (code|password)|single[- ]use code|verification code|security (code|alert|notice)|alerta de seguridad|\botp\b|2fa|two[- ]factor|sign[- ]?in|log[- ]?in|signed in|new (device|login)|acceso no exitoso|reset your password|password (reset|has been reset|change[d]?)|passkey|confirmation code|verify (your identity|it'?s you)|verifying it'?s you|identity verification|new api token|recovery (code|email|phone)|account (access|security|activity)|account data|(access|permission)s? to your (google |microsoft |apple )?account|granted access)\b/i;
const RECORD_RE = /\b(receipt|invoice|your order|your (\S+ ){1,3}order (on|from|placed|of)|order (confirmation|confirmed|#|no\.?|number|placed)|payment (received|confirmation|confirmed|successful|sent|made|complete[d]?)|thank you for your (order|purchase|payment)|purchase confirmation|tax invoice|you (just )?(tipped|paid|sent)|transfer (sent|received))\b/i;
/**
 * Consequential commercial wording (2026-09-06): a renewal, an upcoming charge, a trial
 * ending, a cancellation / booking / payment deadline, a price change or an expiring quote.
 * These are decisions with a cost, never noise and never a settled record — they route to
 * action_required (Today) and surface as a Live Now "renewal" signal. Deliberately excludes
 * generic "offer ends" bait, which stays marketing.
 */
export const COMMERCIAL_RE = /\b(renews? (on|in|automatically|soon)|auto-?renew(al|s|ing)?|will (be |soon be )?(charged|billed|renewed)|upcoming (charge|payment|renewal|bill|invoice)|(your )?trial (is )?(ends?|ending|expires?|expiring)|(subscription|membership|plan) (renewal|will renew|is renewing|ends?|is ending|expires?)|cancel (by|before)|cancellation deadline|last (day|chance) to cancel|(pay|book|reserve|confirm|respond) (by|before) (\d|monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow)|payment (is )?due|due date|price (increase|rise|change|update|adjustment)|new (price|pricing|rates?|tariff)|changes? to your (price|pricing|rates?|tariff|plan|subscription|energy|electricity|gas|broadband|fees?)|(quote|estimate|reservation|hold|seat) (expires?|expiring|will expire))\b/i;
const OUTSTANDING_RE = /\b(overdue|past due|failed|declined|unpaid|due|complete your (order|purchase|checkout)|finish (your )?(order|checkout)|left in your (cart|basket)|cart)\b/i;
const MARKETING_RE = /\b(sale|% ?off|discount|deal|offer|voucher|promo|last chance|don'?t miss|flash|clearance|webinar|live session|livestream|masterclass|workshop|meetup|summit|register now|save your seat|newsletter|digest|introducing|new (in|arrivals?)|limited edition|beneficios|oferta|descuento|exclusiv|tiempo limitado)\b/i;
const STATUS_RE = /\b(update[sd]? (to|on)|has changed|changes? to|announc|now available|check your|general availability|\bga\b|survey|feedback|incident|outage|downtime|maintenance|post-?mortem|status update|terms (of (use|service))?|privacy|policy|legal notice|user agreement|data (contribution|sharing|use)|settings|welcome (to|aboard)|getting started|get started|set ?up your|onboarding|activate your|trial (has )?(ended|expired)|(subscription|plan|membership) (has )?(ended|expired|been cancelled|was cancelled)|shipped|dispatched|out for delivery|delivered|on (its|the) way|ready for (collection|pickup)|track(ing)? your|upcoming order|will ship|next (order|delivery|shipment)|renews? (in|on)|auto-?renew|application (result|status|outcome|update|received|decision)|your application|interview|offer letter|we regret|unfortunately|congratulations,? (you|your)|shortlist|accelerator)\b/i;
const FULFILMENT_RE = /\b(shipped|dispatched|out for delivery|delivered|has arrived|on (its|the) way|ready for (pick ?up|collection)|ready to collect|track(ing)? your)\b/i;
const CONVERSATION_RE = /^(re|fwd?|aw|sv|vs):|\?\s*$|\b(could you|can you|would you|please (send|confirm|review|let me know)|what do you think|are you (free|available)|thanks for|thank you for (your|the) (email|message|reply))\b/i;
/** Wording that keeps a stale notice/onboarding from being noise. */
const NOTICE_BLOCK_RE = /\b(action required|deadline|by \d|before \d|expires?|expiring|must|required|security|password|sign[- ]?in|verify|suspend|terminat|delete|final (notice|reminder)|complete your|set ?up|confirm your|activate|next steps?)\b/i;

const FREEMAIL = /^(gmail|googlemail|yahoo|hotmail|outlook|live|icloud|me|proton(mail)?|gmx|web|mail)\.(com|ie|co\.uk|de|es|mx|net|org)$/i;
// Company mailboxes that are automated even without a List-Unsubscribe header (2026-09-06:
// aligned with the index classifier — hello@/info@/news@/team@ brands were landing in Review).
const AUTOMATED = /^(no-?reply|noreply|donotreply|do-not-reply|notifications?|alerts?|mailer|automated|bounce|system|invoice|receipts?|billing|statements?|hello|info|team|news|offers?|marketing|updates?|newsletter|digest|community|care|contact|feedback|survey|promotions?|deals?|store|shop|sales)([._+-]|@|$)/i;
export const SHARED_RELAY = /^(stripe\.com|mail\.stripe\.com|googlegroups\.com|substack\.com|mailchimp\.com|sendgrid\.net|hubspot\.com|intercom-mail\.com|zendesk\.com|freshdesk\.com|helpscout\.net|brevosend\.com|greenhouse-mail\.io)$/i;

/** Lifecycle windows — deliberately few and shared across intents. */
export const WINDOWS = {
  /** status updates / onboarding / trial-ended / upcoming-order: kept while current. */
  statusCurrentDays: 14,
  /** …then "waiting" until stale. */
  statusStaleDays: 30,
  /** marketing/bulk mail is stale (unhandled) after this. */
  marketingStaleDays: 7,
  /** an upcoming-order / renewal reminder is actionable while its window is assumed open. */
  orderWindowDays: 30,
} as const;

/**
 * td76 — purpose over sector. A bank, airline or clinic also sends marketing and receipts; the sender's
 * identity alone no longer protects those. Protection stays when the SUBJECT carries the sector's
 * consequential wording (statement, flight, appointment…), for government/housing senders, for travel
 * records (a booking may be upcoming), and for anything the intent rules already hold.
 */
const PURPOSE_CLEARS: Partial<Record<Sector, Intent[]>> = { finance: ["marketing", "transaction_record"], health: ["marketing", "transaction_record"], travel: ["marketing"] };
/** A bill without payment evidence in its subject is an open obligation, not a settled record (audit 2026-10-31: past-due notices beside 'invoice is ready' mail). */
const BILL_RE = /\b(invoice|bill|statement|rechnung|factura|facture|fattura|faktura)\b/i;
/** Completion wording the record rule misses: a repayment made, a plan paid off, money sent/received, an order completed. */
const SETTLED_RE = /\b(all paid up|repayment (made|received)|got your (final )?[a-z ]{0,20}(payment|repayment)|received your [a-z ]{0,20}payment|money'?s been sent|received your money|order complete|thanks for your recent purchase)\b/i;
const PAID_RE = /\b(receipt|(has been|was|been|you'?ve|fully) paid|paid in full|payment (received|confirmation|confirmed|successful|complete[d]?)|thank you for your (payment|purchase))\b/i;
/** Negated or future payment ("not yet paid", "to be paid by") is never evidence of settlement (review 2026-11-01). */
const NOT_PAID_RE = /\b(not (yet )?(been )?paid|(hasn'?t|haven'?t|wasn'?t|isn'?t|weren'?t) (yet )?(been )?paid|unpaid|to be paid|awaiting payment|payment (is )?(due|pending|outstanding))\b/i;
/** A payment problem (past due, failed or declined payment, card to update) — the sender's records are not proof of settlement. */
export const isPaymentProblem = (subject: string): boolean =>
  /\b(past due|overdue|unpaid|payment [^.]{0,40}(failed|declined|unsuccessful)|card (was )?declined|couldn'?t process your [a-z ]{0,20}payment|update your (payment|billing|card))\b/i.test(subject)
  || classifyAutomated(subject).families.some((f) => f === "payment_failure" || f === "account_past_due" || f === "suspension_risk");
/**
 * td76 — account/service wording. A bulk sender's subject is marketing by default only when it does NOT read like an
 * account, billing, access or service notice ("Reset your account password", "Your Activation Code", "scheduled for
 * deletion", "billing caps", "Updated terms"): those go to Review, never archived on the sender's bulk identity alone.
 */
const ACCOUNT_NOTICE_RE = /\b(account|password|passcode|code|sign[- ]?(in|up)|log (back )?in|verif\w*|confirm\w*|activat\w*|billing|bill|payments?|sepa|refill|subscription|plan|pricing|terms|polic(y|ies)|privacy|security|rate limit\w*|limits?|spend cap|caps?|delet\w*|suspend\w*|order|refund|regist\w*|reminder|important|updates? (to|in|on)|changes? (coming|to)|card|transactions?|activity|frozen|blocked|pin|results?|documents?)\b/i;
/** td76 — a ticket/booking purchase may be for an event still ahead (a ticket bought in autumn for New Year's Eve): kept until it is half a year old. */
const TICKET_RE = /\b(tickets?|booking|buchung|reserv\w*|admission|entradas?|billetes?)\b/i;
const TICKET_SENDER_RE = /ticket|tickster|eventbrite|fatsoma|dice\.fm/i;
const TICKET_HOLD_DAYS = 180;
/** Who a payment problem belongs to: the sender's domain, or its account token on a shared relay (Stripe "…+acct_X@stripe.com"). */
export function billingKey(email: string): string {
  const [local = "", domain = ""] = email.toLowerCase().split("@");
  const acct = /acct_[a-z0-9]+/.exec(local)?.[0];
  if (SHARED_RELAY.test(domain)) return acct ? `${acct}@${domain}` : email.toLowerCase();
  if (FREEMAIL.test(domain)) return email.toLowerCase(); // one person's overdue notice says nothing about other Gmail users
  // The company, not the mailbox: billing.vendor.com and vendor.com share one key (vendor.co.uk keeps three labels).
  const parts = domain.split(".");
  const n = parts.length >= 3 && /^(co|com|org|net|gov|ac)$/.test(parts[parts.length - 2]!) && parts[parts.length - 1]!.length === 2 ? 3 : 2;
  return parts.slice(-n).join(".");
}
const protectedSubject = (subject: string) => SECTOR.some((s) => s.protected && s.subject.test(subject));
/** A bill with no payment evidence in its subject (any language the rules know) — an open obligation, not a record. */
const isUnsettledBill = (subject: string): boolean => BILL_RE.test(subject) && (!PAID_RE.test(subject) || NOT_PAID_RE.test(subject));
/** The subject itself shows the money moved (receipt, repayment made, "you sent €…"). */
const hasPaymentEvidence = (subject: string): boolean => !NOT_PAID_RE.test(subject) && (PAID_RE.test(subject) || SETTLED_RE.test(subject) || /\byou (just )?(sent|paid|tipped)\b/i.test(subject));
/** td76 purpose over sector: bulk marketing (unsubscribe/Promotions evidence) or a paid record, no relationship, no consequential subject. */
function purposeClearsSector(m: MessageMetadata, sector: Sector, intent: Intent, relationship: Relationship): boolean {
  const bulkEvidence = m.hasListUnsubscribe || (m.labelIds ?? []).includes("CATEGORY_PROMOTIONS");
  // Marketing clears a sector only on real marketing wording — never on the sender's bulk identity alone ("Unusual activity on your card").
  return relationship === "none" && !protectedSubject(m.subject) && (PURPOSE_CLEARS[sector]?.includes(intent) ?? false) && (intent !== "marketing" || (bulkEvidence && MARKETING_RE.test(m.subject)));
}

/** Sector from sender/subject; `protected` flags the safety guardrail. */
export function classifySector(fromEmail: string, fromName: string, subject: string): { sector: Sector; protected: boolean; by?: string } {
  for (const s of SECTOR) {
    const bySender = s.sender.test(fromEmail) || s.sender.test(fromName);
    const bySubject = s.subject.test(subject);
    if (bySender || bySubject) return { sector: s.sector, protected: s.protected, by: bySender ? "sender" : "subject" };
  }
  return { sector: "unknown", protected: false };
}

/** Describe one message. Pure function of message + context. */
export function describe(m: MessageMetadata, ctx: SemanticContext): SemanticView {
  const ev: string[] = [];
  const labels = m.labelIds ?? [];
  const domain = (m.fromEmail.split("@")[1] ?? "").toLowerCase();
  const subj = m.subject;
  const ageDays = Math.max(0, Math.floor((Date.now() - Date.parse(m.receivedAt)) / 864e5));
  const p = ctx.profile;

  // ── sector ──
  const sec = classifySector(m.fromEmail, m.fromName, subj);
  let sector: Sector = p?.sector && p.sector !== "unknown" ? p.sector : sec.sector;
  if (sector !== "unknown") ev.push(`sector=${sector} (${p?.sector && p.sector !== "unknown" ? "profile" : sec.by})`);

  // ── relationship ──
  let relationship: Relationship = "none";
  if (ctx.myThreads.has(m.threadId)) { relationship = "active"; ev.push("relationship=active (you replied in this thread)"); }
  else {
    // "known" means you correspond with this sender. Relay/billing mailboxes (Stripe receipts,
    // invoice+…@, no-reply) never earn it — replying to a merchant is not a relationship with its relay.
    const relayish = SHARED_RELAY.test(domain) || AUTOMATED.test(m.fromEmail.split("@")[0] ?? "") || m.isFromNoReply;
    const known = !relayish && (ctx.sentToDomains.has(domain) || (p?.repliedThreads ?? 0) > 0);
    if (known) { relationship = "known"; ev.push(`relationship=known (you have written to ${domain})`); }
  }

  // ── senderType ──
  let senderType: SenderType = p?.senderType ?? "unknown";
  if (senderType === "unknown") {
    const local = m.fromEmail.split("@")[0] ?? "";
    if (sec.protected && sec.by === "sender") senderType = "institution";
    else if (m.hasListUnsubscribe || labels.includes("CATEGORY_PROMOTIONS")) senderType = "bulk";
    else if (m.isFromNoReply || AUTOMATED.test(local)) senderType = "service";
    else if (FREEMAIL.test(domain) || relationship === "active" || (/\s/.test(m.fromName.trim()) && !/team|support|hello|info|news/i.test(m.fromName))) senderType = "person";
    else if (sector !== "unknown") senderType = "institution";
  }
  ev.push(`senderType=${senderType}${p ? " (profile)" : ""}`);
  if (sector === "unknown" && (senderType === "bulk" || senderType === "service")) sector = "general";

  // ── intent (first match wins; order = safety first) ──
  let intent: Intent = "unknown";
  let actionableReason: string | undefined;
  const upcoming = /\b(upcoming order|will ship|next (order|delivery|shipment)|renews? (in|on)|auto-?renew)\b/i.test(subj);
  if (SECURITY_RE.test(subj)) intent = "security_account";
  else if (ACTIONABLE_RE.test(subj) || (upcoming && ageDays < WINDOWS.orderWindowDays)) { intent = "action_required"; actionableReason = subj.match(ACTIONABLE_RE)?.[0] ?? "upcoming order/renewal — change window open"; }
  // A payment failure or account/security notice the regex above misses ("We couldn't process your renewal payment",
  // filed under Promotions) is still never noise: the vNext notice rules decide, so Tidy cannot archive it.
  else if (classifyAutomated(subj).families.some((f) => NEVER_NOISE.has(f))) { intent = "action_required"; actionableReason = `notice: ${classifyAutomated(subj).families.join("/")}`; }
  // Consequential commercial notice (renewal / charge / deadline / price change): a decision with a cost.
  else if (COMMERCIAL_RE.test(subj) && !MARKETING_RE.test(subj)) { intent = "action_required"; actionableReason = `commercial: ${subj.match(COMMERCIAL_RE)?.[0] ?? "renewal or charge"}`; }
  else if (relationship === "active" || (senderType === "person" && CONVERSATION_RE.test(subj))) intent = "conversation";
  // td76: a reply ("Re:/Sv:/AW:") from a real, non-bulk address is someone answering you, even from info@ (pilot review 2026-10-31).
  else if (/^(re|aw|sv|vs):/i.test(subj) && !m.hasListUnsubscribe && (!m.isFromNoReply || labels.includes("CATEGORY_PERSONAL"))) intent = "conversation";
  // A notice that someone messaged you points at a person's message (Tinder, Airbnb hosts): never noise.
  else if (/\b(sent you a (new )?message|new message from|you have a new message)\b/i.test(subj)) intent = "conversation";
  // Fulfilment/shipping progress is a status update even when it mentions "your order" — the record is the receipt, not the tracking mail.
  else if (FULFILMENT_RE.test(subj)) intent = "status_update";
  else if ((RECORD_RE.test(subj) || SETTLED_RE.test(subj)) && !OUTSTANDING_RE.test(subj)) intent = "transaction_record";
  else if (STATUS_RE.test(subj)) intent = "status_update";
  else if (MARKETING_RE.test(subj) || (senderType === "bulk" && !CONVERSATION_RE.test(subj) && !ACCOUNT_NOTICE_RE.test(subj))) intent = "marketing";
  else if (senderType === "person") intent = "conversation";
  // An automated/unknown sender with bulk evidence (Gmail Promotions or List-Unsubscribe) and no other
  // discernible purpose IS marketing — the subject is just keyword-free ("Meet the new serum").
  else if ((senderType === "service" || senderType === "unknown") && !FREEMAIL.test(domain) && relationship === "none" && (labels.includes("CATEGORY_PROMOTIONS") || m.hasListUnsubscribe) && !CONVERSATION_RE.test(subj) && !ACCOUNT_NOTICE_RE.test(subj)) {
    intent = "marketing"; ev.push("intent=marketing (bulk evidence, no other purpose)");
  }
  // Identity inferred from purpose: automated records/notices/marketing come from services, not people.
  if (senderType === "unknown" && !FREEMAIL.test(domain) && (intent === "transaction_record" || intent === "status_update" || intent === "marketing")) {
    senderType = intent === "marketing" ? "bulk" : "service";
    ev.push(`senderType=${senderType} (inferred from intent)`);
    if (sector === "unknown") sector = "general";
  }
  ev.push(`intent=${intent}`);

  // ── lifecycle ──
  let lifecycle: Lifecycle;
  if (intent === "transaction_record") lifecycle = "resolved";
  else if (intent === "action_required" || intent === "security_account") lifecycle = "current";
  else if (intent === "conversation") lifecycle = relationship === "active" ? "current" : ageDays < WINDOWS.statusCurrentDays ? "current" : "waiting";
  else if (intent === "status_update") {
    const acknowledgedOutcome = /\b(application|interview|offer|we regret|congratulations|shortlist|accelerator)\b/i.test(subj) && !m.unread;
    lifecycle = acknowledgedOutcome ? "resolved" : ageDays < WINDOWS.statusCurrentDays ? "current" : ageDays < WINDOWS.statusStaleDays || NOTICE_BLOCK_RE.test(subj) ? "waiting" : "stale";
  } else if (intent === "marketing") lifecycle = ageDays >= WINDOWS.marketingStaleDays ? "stale" : "current";
  else lifecycle = ageDays >= WINDOWS.statusStaleDays ? "stale" : "current";
  ev.push(`lifecycle=${lifecycle} (${ageDays}d${m.unread ? ", unread" : ""})`);

  // ── risk ──
  let risk: Risk = "normal";
  let protectedBy: string | undefined;
  const sectorProtected = sec.protected || (p?.sector && ["finance", "government_legal", "health", "housing", "travel"].includes(p.sector));
  const purposeClears = sectorProtected && !(sec.protected && !PURPOSE_CLEARS[sec.sector]) && purposeClearsSector(m, sector, intent, relationship);
  if (purposeClears) ev.push(`sector=${sector} not protecting: ${intent} by purpose`);
  if (sectorProtected && !purposeClears) protectedBy = `sector:${sector}`;
  else if (intent === "transaction_record" && isUnsettledBill(subj)) protectedBy = "unsettled_invoice";
  else if (intent === "transaction_record" && ageDays < TICKET_HOLD_DAYS && (TICKET_RE.test(subj) || TICKET_SENDER_RE.test(m.fromEmail))) protectedBy = "possible_upcoming_event";
  // The payment itself (a receipt, "repayment made", "you sent €…") is settlement evidence; an order or bill from that sender is not.
  else if (intent === "transaction_record" && !hasPaymentEvidence(subj) && ctx.billingIssueSenders?.has(billingKey(m.fromEmail))) protectedBy = "open_billing_issue";
  else if (intent === "security_account") protectedBy = "security_account";
  else if (relationship === "active") protectedBy = "your_thread";
  if (protectedBy) { risk = "protected"; ev.push(`risk=protected (${protectedBy})`); }
  else if (senderType === "unknown" || intent === "unknown") { risk = "uncertain"; ev.push("risk=uncertain (identity or intent unknown)"); }
  else ev.push("risk=normal");

  return { senderType, sector, intent, relationship, lifecycle, risk, ageDays, evidence: ev, protectedBy, actionableReason };
}
