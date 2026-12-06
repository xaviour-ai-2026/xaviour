/**
 * Automated communication: consequence and repetition (Phase 3A attention work).
 * Automated does not mean unimportant. This module decides, from HEADERS ONLY (sender and subject) and with no
 * model, whether an automated message is a consequential notice (a payment failed, an account is past due, a
 * security violation, a support case got a reply), low-value noise, or uncertain. Uncertain is the only case a
 * model is asked about, and an unanswered uncertain notice is "not understood", never quiet.
 * It also derives a deterministic grouping key for repetitive machine events (seven builds of one app, six mails
 * on one support case) so they form one Situation whose latest state supersedes the earlier ones.
 * High recall on purpose: a false positive costs one look; a false negative is a false CLEAR.
 * Pure functions, no I/O, no content stored: the output is a closed vocabulary.
 */

export type NoticeFamily =
  | "payment_failure" | "account_past_due" | "suspension_risk" | "action_required" | "action_advised" | "deprecation"
  | "security_violation" | "security_alert" | "account_control_change" | "budget_threshold" | "support_case_reply" | "support_case_opened" | "booking_change" | "auth_security"
  // Phase 3G lifecycle: a registration awaiting approval (settled by its approval), and the reminder of a confirmed event.
  | "registration_pending" | "event_reminder"
  // Phase 3G: money that is not (fully) settled, and money going back: never a settlement of anything.
  | "payment_partial" | "payment_refund"
  // Recovery 2026-11-05: a bill that falls due soon (not past due), and a deposit paid (a receipt, not money owed).
  | "payment_due" | "deposit_paid"
  // Payment evidence 2026-11-13: a deposit asked for with no time stated (never "due soon"), and a payment notice whose
  // subject does not say the money arrived ("Payment for deposit #…"): status not confirmed, never told as paid.
  | "payment_requested" | "payment_notice"
  // Recovery 2026-11-05, security tier (i): vNext placement only (noticeFamiliesOf), never from classifyAutomated.
  | "security_urgent";
/** Good news that settles an earlier notice of the listed families in the same Situation. */
export type ResolvingSignal = "payment_received" | "issue_resolved" | "registration_approved";
export type AutomatedClass = "AUTOMATED_CONSEQUENTIAL" | "AUTOMATED_LOW_VALUE" | "AUTOMATED_UNCERTAIN";
export interface AutomatedVerdict { cls: AutomatedClass; families: NoticeFamily[]; severity: "high" | "medium" | "none"; resolves: NoticeFamily[]; signals: ResolvingSignal[] }

/** Past due by its own words. "Payment (is) due" alone stays in the family too (Tidy reads these families: semantics.ts). */
const PAST_DUE_RE = /\bpast[- ]due\b|\boverdue\b|\boutstanding (balance|payment|invoice)\b|\bunpaid (invoice|balance|bill)\b|\b(pay\w*|invoice|bill|balance|amount|account|subscription|renewal)\b.*\bfinal (notice|reminder)\b|\bfinal (notice|reminder)\b.*\b(pay\w*|invoice|bill|balance|amount|account|subscription|renewal)\b/i;
/** Audit 2026-11-05 (P8): a bill or payment due in N days, on a date, by a day or soon: an obligation ahead, not past due. */
const DUE_SOON_RE = /\b(bill|payment|invoice|balance|amount|premium|rent|instal?ment|subscription|renewal)\b.{0,30}\bdue (in \d{1,3} (days?|weeks?)|within\b|on\b|by\b|soon\b|tomorrow\b|next\b)|\bdue date (is )?(approaching|coming up|soon|tomorrow|in \d{1,3} days?)\b/i;
/** A deposit subject that is not a plain receipt: something failed, or money remains. */
const DEPOSIT_OPEN_RE = /\b(balance|remaining|remainder|still|outstanding|owed|due|instal?ments?|partial|partly|part|fail\w*|declin\w*|unsuccessful|rejected|unable|could ?n[o']t|could not)\b/i;
/**
 * Payment evidence 2026-11-12: a deposit subject that ASKS for the money (instructions, how to pay, a link, a request, a
 * reminder, "not yet received") is a payment requested, and one whose payment is still on its way is not confirmed. Neither
 * is a receipt, so neither is told as "A deposit was paid". Checked after DEPOSIT_OPEN_RE; it never lowers a demand.
 * 2026-11-13: a receipt needs an affirmative word (DEPOSIT_AFFIRMED_RE). "Payment for deposit #…" has none: a payment notice.
 */
const DEPOSIT_ASKED_RE = /\b(instructions?|how to|please pay|pay (your|the|a|now)|to pay|payment (link|request|reminder|details|options?)|requests?|requested|reminders?|awaiting|complete your|make (your|a|the)|deposit (payment )?(is )?(required|needed))\b|(\bnot|n't) (yet )?(been )?(received|paid|made)\b|\b(have|has)(n't| not) (yet )?received\b/i;
const DEPOSIT_PENDING_RE = /\b(processing|being processed|in progress|initiated|pending|scheduled|submitted|on its way)\b/i;
const DEPOSIT_AFFIRMED_RE = /\b(received|paid|successful|successfully|confirmed|completed|receipt|thank you for your (deposit )?payment)\b/i;
/** A payment the subject itself says is still on its way (and neither asks for money nor reports a remainder): pending, not completed. */
export const isPaymentPending = (subject: string): boolean => /\b(payment|deposit)\b/i.test(subject) && DEPOSIT_PENDING_RE.test(subject) && !DEPOSIT_OPEN_RE.test(subject) && !DEPOSIT_ASKED_RE.test(subject);
/** A deposit asked for in words the receipt rule does not see ("your deposit is due", "how to pay your deposit"). */
const DEPOSIT_DUE_RE = /\bdeposit (is |is now |now )?due\b|\b(how to pay|please pay|pay) (your|the|a) ([\w-]+ ){0,2}deposit\b/i;
/**
 * Pre-release S1: a password changed, updated or reset, in the common wordings ("has been successfully changed", "has
 * changed", "was recently changed", "we've updated your password", "password change notification"). An instruction
 * ("reset your password", "how to reset your password"), advice, a question or a product name is not a change and does
 * not match: "we/you/someone changed your password" counts only as the subject's own statement (at its start or after a
 * colon or dash, with no question mark, and not "your password manager / policy / settings").
 */
const PASSWORD_CHANGE_RE = /\bpassword('s| has)? (been |was |is |just )?(successfully |recently |just )?(been )?(reset|changed|updated)\b|\bpassword for your [\w .'-]{1,40}?(has been |was )(changed|reset|updated)\b|(?:^|[:–—-]\s+)(?!.*\?)(we|you|someone)('ve| have)? (just |recently |successfully )?(changed|reset|updated) your ([\w'-]+ ){0,3}?password\b(?! (manager|policy|policies|requirements?|settings?|vault|app|generator|rules?|strength|tips?))|(?:^|[:–—-]\s+)successfully (changed|reset|updated) (your )?password\b|\bpassword (change|reset) (was |is |has been )?(notification|confirmation|confirmed|complete|completed|successful)\b|(?:^|[:–—-]\s+|\baccount )password change\s*$/i;
const FAMILY_RULES: [NoticeFamily, "high" | "medium", RegExp][] = [
  ["payment_failure", "high", /\bpayment( method)? (was |has been |has |is )?(declined|failed|unsuccessful|rejected)|\bpayment failure\b|\b(card|charge|transaction|direct debit|renewal|auto-?renew(al)?) (was |has been |has )?(declined|failed|rejected|unsuccessful)|\b(could ?n[o']t|could not|unable to|failed to|can'?t) (process|charge|collect|take|renew|complete)\b|\b(payment|payout|transfer|charge|renewal|refund|order) could ?n[o']?t? be (processed|taken|completed|charged|renewed)\b|\b(payment|payout|transfer|charge|renewal|refund) could not be (processed|taken|completed|charged|renewed)\b|\bbilling (problem|issue|failure)\b|\bchargeback\b|\bdispute (opened|filed|received)\b/i],
  ["account_past_due", "high", new RegExp(`${PAST_DUE_RE.source}|\\bpayment (is )?(now )?due\\b`, "i")],
  ["payment_due", "high", DUE_SOON_RE],
  ["payment_requested", "high", DEPOSIT_DUE_RE],
  ["suspension_risk", "high", /\bat risk of (suspension|closure|termination|deletion|being)\b|\b(will|may|scheduled to) be (suspended|closed|terminated|deactivated|deleted|disabled|downgraded|shut ?down)\b|\b(account|service|subscription|project|domain|access|workspace|organi[sz]ation)\b.{0,30}\b(suspended|disabled|locked|restricted|deactivated|terminated)\b|\b(account|service|project|subscription|domain) (suspension|closure|termination|interruption)\b|\bservice interruption\b|\b(domain|certificate|subscription|licen[cs]e|trial|plan|access|card)\b.{0,40}\b(expiring|about to expire|has expired|expired|expires (today|tomorrow|soon|in \d)|ends (today|tomorrow|soon|in \d))\b/i],
  ["action_required", "high", /(?<!\bno )(?<!\bno further )\baction (is )?(required|needed)\b|\b(response|reply|verification|update|review|confirmation) (is )?required\b|\brequires? your (attention|action|response|approval)\b|\bimmediate (action|attention)\b|\bact (now|by)\b|\b(you )?must (update|confirm|verify|migrate|respond|act)\b/i],
  ["action_advised", "high", /(?<!\bno )(?<!\bno further )\baction (is )?(advised|recommended)\b/i],
  ["deprecation", "medium", /\bdeprecat(ed|ing|ion)\b|\bend[- ]of[- ](life|support|sale)\b|\b(will be|being|scheduled for) (retired|removed|discontinued|decommissioned|sunset)\b|\bretirement of your\b|\b(migration|upgrade) (is )?(required|needed)\b/i],
  ["security_violation", "high", /\bsecurity (violation|incident|risk|risks|issue|issues|breach|finding|findings)\b|\b(high|critical|severe)[- ](severity|security|risk)\b|\bvulnerabilit(y|ies)\b|\bdata breach\b|\b(has|have|may have) been compromised\b|\bunauthori[sz]ed (access|activity|use|charge)\b|\b(exposed|leaked) (credential|secret|key|password)s?\b/i],
  ["security_alert", "high", /\bsecurity (alert|warning)\b|\bsuspicious (activity|sign|login|access)\b|\bunusual (activity|sign[- ]?in)\b/i],
  ["budget_threshold", "high", /\bbudget\b.*\b(exceed|threshold|alert|limit)|\b(exceed(ed|ing|s)?|over|reached|approaching) (your |the )?(budget|spending limit|quota|usage limit|alert threshold|credit limit)\b|\b(cost|billing|spend|usage) (alert|anomaly|spike)\b|\bquota (exceeded|reached|exhausted)\b/i],
  ["support_case_reply", "medium", /\bnew (reply|correspondence|response|comment|update|message) (on|added|to|in|from|for)\b.*\b(case|ticket|request|incident|issue)\b|\b(case|ticket|request|incident)\b.*\bnew (reply|correspondence|response|comment)\b|\[(case|ticket) [#\w-]+\].*\b(new|reply|correspondence|response|update)\b|^\s*re:\s*\[?(case|ticket|request)\b/i],
  ["support_case_opened", "medium", /\byou('ve| have)? opened a (new )?(support )?(case|ticket|request)\b|\b(new )?support (case|ticket|request) (has been |was )?(opened|created)\b/i],
  ["booking_change", "medium", /\b(booking|reservation|flight|trip|itinerary|appointment|order|delivery|event|meeting|class|session|interview)\b.*\b(cancell?ed|cancellation|rescheduled|postponed|delayed|has (been )?(changed|moved))\b|\b(cancell?ed|rescheduled|postponed|delayed)\b.*\b(booking|reservation|flight|trip|appointment|order|delivery|event|meeting)\b|\b(schedule|gate|time|date) change\b/i],
  // Who controls the account changed: a second factor turned off, the sign-in email or a recovery method changed.
  // A takeover looks exactly like this, so it needs the user unless their own word confirms they did it. A body's "if
  // this was you, ignore this" is not that word.
  ["account_control_change", "high", /\b(two[- ](factor|step)|2[- ]step|2fa|mfa|multi[- ]factor)( authentication| verification| sign[- ]?in)? (was |has been |is |is now )?(disabled|removed|turned off|deactivated|switched off|off)\b|\b(turned|switched) off (two[- ](factor|step)|2[- ]step|2fa|mfa|multi[- ]factor)\b|\b(security key|passkey|authenticator( app)?|mfa device|2fa device)s? (was |has been |were )?(removed|disabled|deleted|deactivated)\b|\brecovery (email|phone|number|method|address|information|info|options?)( address| number)?( for your [\w ]{1,30})? (was |were |has been |have been )?(changed|updated|added|removed|deleted|replaced)\b|\baccount recovery (was |has been )?(requested|started|initiated|changed)\b|\byour ((account|login|sign[- ]?in|primary) )?email( address)? (was |has been |is )?(changed|updated|replaced)\b/i],
  ["payment_partial", "high", /\b(partial|part) payment\b|\bpartially paid\b|\binstal?ment\b|\bbalance (is )?still due\b|\bremaining balance\b/i],
  // Audit 2026-11-05 (P9): "Payment for deposit", "Deposit received" is a receipt. Only failure or remainder wording
  // makes it a part payment (classifyAutomated), so a paid deposit no longer sits in Now as "act".
  // 2026-11-12: "payment" beside "deposit" is not proof of payment: a request or a payment still processing is re-filed
  // by classifyAutomated (DEPOSIT_ASKED_RE → payment_requested, DEPOSIT_PENDING_RE → not understood, no affirmative
  // word → payment_notice).
  ["deposit_paid", "high", /\bdeposit\b.{0,40}\b(payment|received|paid)\b|\b(payment|received|paid)\b.{0,40}\bdeposit\b/i],
  ["payment_refund", "medium", /\brefund(ed|s)?\b|\bchargeback\b|\breversal\b/i],
  ["registration_pending", "medium", /\b(registration|application|request|booking|order) (is )?(pending|awaiting) (approval|review|confirmation)\b|\bpending approval\b/i],
  // "Starts tomorrow / today / in N days": consequential only with the user's registration in the same Situation (derive.ts
  // reads it as information otherwise), so generic event marketing stays routine.
  ["event_reminder", "medium", /\b(is )?(starting|starts|begins|beginning|kicks off) (tomorrow|today|tonight|in \d+ (hours?|days?)|soon)\b|\b(tomorrow|today)['’]?s? (event|session|workshop|meetup)\b/i],
  ["auth_security", "medium", new RegExp(`\\bnew (login|log[- ]in|sign[- ]?in|device|location)\\b|${PASSWORD_CHANGE_RE.source}|\\breset requested\\b|\\bsign[- ]?in (attempt|from a new|blocked)\\b|\\b(two[- ](factor|step)|2fa|mfa|multi[- ]factor|recovery (email|phone)|security key)( authentication| verification)? (was |has been )?(disabled|removed|changed|added|turned off)\\b|\\baccount (recovery|access) (requested|changed)\\b|\\bemail address (was |has been )?changed\\b`, "i")],
];

/**
 * Good news settles only what it is about: a received payment settles a payment failure or a past-due notice; a
 * closed case settles a case reply. It never settles a suspension, security or budget notice (those need the user),
 * and a subject that also carries a condition, a negation or a remainder ("unless payment has been received",
 * "partial payment received") is not good news. Good news never closes a notice and never lowers its demand: it is a
 * hint attached to it ("this may be settled"), which the user confirms. A header cannot prove which product or invoice
 * a payment was for (review round 4: another product of the same vendor, a "Deposit:" prefix).
 */
const RESOLVING: [ResolvingSignal, NoticeFamily[], RegExp][] = [
  // The whole subject must be the plain statement: an optional product name in title case ("Acme Workspace:"), the
  // statement, an optional "for <account or reference>" that contains a dot or a digit, nothing else. Anything before
  // or after it ("Part payment received", "... processed for reversal", "... then charged back") is not good news.
  // Case-sensitive on purpose (the product name must be in title case); a miss only means nothing is lowered.
  ["payment_received", ["payment_failure", "account_past_due"], /^\s*(?:[A-Z][\w&.-]*(?: [A-Z][\w&.-]*){0,3}:\s*)?(?:[Ww]e(?:'ve| have) received your payment|[Pp]ayment (?:was |has been )?(?:received|successful)|[Tt]hank you for your payment)(?: for (?:[Ii]nvoice |[Oo]rder |[Aa]ccount )?(?=[\w.#-]*[\d.])[\w.#-]+)?[.!]?\s*$/],
  ["issue_resolved", ["support_case_reply", "support_case_opened"], /\b(case|ticket|request|incident) [#\w -]{0,24}(has been |is |was )?(resolved|closed)\b/i],
  ["registration_approved", ["registration_pending"], /\bregistration (approved|confirmed|accepted)\b|\byour (registration|application|request) (has been |was )?(approved|accepted|confirmed)\b/i],
];
// A safety net under the exact form above: words that mean the payment is not (or not yet, or not fully) settled.
const NOT_GOOD_NEWS_RE = /\b(unless|until|if|not|no|never|without|partial|partially|partly|part|short|insufficient|minimum|still|remaining|outstanding|due|but|however|pending|awaiting|needed|required|returned|reversed|reversal|refunded|late|held|hold|duplicate|wrong|verify|confirm|review|dispute[ds]?|charged ?back|chargeback)\b|\?|\b(fail|declin|overdue|past due|suspend|expir|reject|denied|refused|lost|cancel)/i;

/** Transient or routine: codes and links the user asked for, receipts, acknowledgements, reminders, marketing. */
const LOW_VALUE_RE = /\b(sign[- ]?in (code|link)|your .{0,30}\b(code|link)\b|verif(y|ication) (code|your (identity|email))|one[- ]time (code|password)|newsletter|digest|weekly|monthly|round[- ]?up|welcome to|you(['’]ve| have) joined|thank you for (joining|registering|signing up|your (order|purchase))|registration (approved|confirmed)|is starting (soon|tomorrow|today|in)|invoice (is )?available|tax invoice|receipt|order confirm|has (shipped|been delivered)|subscription has been renewed|preferences have been updated|is now available to test|new (follower|connection|post|job)s?|insights?(?=:)|tips|invoice|webinar|invitation to|generally available|terms of (use|service)|updates? to our .{0,40}terms|privacy policy)\b/i;
/** Words that mean something may have gone wrong. They outrank "routine": "your weekly backup failed" is not a digest. */
const TROUBLE_RE = /\b(fail(ed|ure|s)?|error|unable|could ?n[o']t|could not|declined|denied|rejected|blocked|expired|violation|breach|urgent|warning|critical|problem|issue|incident|outage|degraded|down)\b/i;

/**
 * Header-only verdict for an automated message.
 *  - `promo` (the pre-filter's promotion category) keeps only the high-severity families, so "last chance, offer
 *    expires" is not a suspension risk. A newsletter category is NOT narrowed: transactional mail carries
 *    List-Unsubscribe too.
 *  - `bulk` (newsletter or promotion) lets an unmatched subject be low value. Anything else that matches no rule is
 *    UNCERTAIN, not quiet: a role address such as support@ may be a person, and silence is never assumed.
 */
/** Words that mean something may have gone wrong (beta blocker 2). Declared after TROUBLE_RE on purpose. */
export const hasTroubleWords = (subject: string): boolean => TROUBLE_RE.test(subject);
/**
 * Beta blocker 2 (security review F1): an "unclear" header verdict is settled without guessing quiet. Routine only with
 * POSITIVE routine evidence (the pre-filter's bulk categories: newsletter, promo) and no trouble word; anything else the
 * model could not judge is worth knowing: visible, never Decide, never quiet.
 */
export function settleUnclear(subject: string, category: string | undefined): "consequential" | "low_value" {
  const bulk = category === "newsletter" || category === "promo";
  return bulk && !hasTroubleWords(subject) ? "low_value" : "consequential";
}
export function classifyAutomated(rawSubject: string, opts: { promo?: boolean; bulk?: boolean } = {}): AutomatedVerdict {
  const subject = rawSubject.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
  const hits = FAMILY_RULES.filter(([, severity, re]) => re.test(subject) && !(opts.promo && severity !== "high"));
  // A deposit hit is a receipt only when nothing says otherwise: money remaining or failed → part payment (as before);
  // asked for → a payment requested; still processing → no family at all, and then not understood (never routine, never good
  // news); no word saying the money arrived → a payment notice, status not confirmed.
  const deposit = (): NoticeFamily | null => (DEPOSIT_OPEN_RE.test(subject) ? "payment_partial" : DEPOSIT_ASKED_RE.test(subject) ? "payment_requested" : DEPOSIT_PENDING_RE.test(subject) ? null
    : DEPOSIT_AFFIRMED_RE.test(subject) ? "deposit_paid" : "payment_notice");
  const families = [...new Set(hits.map(([f]) => (f === "deposit_paid" ? deposit() : f)).filter((f): f is NoticeFamily => f !== null))];
  if (!families.length && hits.length) return { cls: "AUTOMATED_UNCERTAIN", families: [], severity: "none", resolves: [], signals: [] };
  if (families.length) return { cls: "AUTOMATED_CONSEQUENTIAL", families, severity: hits.some(([, s]) => s === "high") ? "high" : "medium", resolves: [], signals: [] };
  const resolving = NOT_GOOD_NEWS_RE.test(subject) ? [] : RESOLVING.filter(([, , re]) => re.test(subject));
  const signals = resolving.map(([s]) => s);
  const resolves = [...new Set(resolving.flatMap(([, f]) => f))];
  if (signals.length) return { cls: "AUTOMATED_LOW_VALUE", families: [], severity: "none", resolves, signals };
  if (TROUBLE_RE.test(subject) && !opts.promo) return { cls: "AUTOMATED_UNCERTAIN", families: [], severity: "none", resolves: [], signals: [] };
  if (LOW_VALUE_RE.test(subject) || opts.bulk) return { cls: "AUTOMATED_LOW_VALUE", families: [], severity: "none", resolves: [], signals: [] };
  return { cls: "AUTOMATED_UNCERTAIN", families: [], severity: "none", resolves: [], signals: [] };
}

/**
 * What a consequential notice asks of the user, from the header alone (Phase 3A attention boundary). Important is not
 * the same as "needs you", and header evidence may RAISE attention but never lower a consequential notice below
 * "must know":
 *   act    a human action is clearly required: a declined payment, an account past due, a suspension risk, an
 *          unresolved security violation, explicit "action required" wording, a change of who controls the account
 *          (second factor off, sign-in email or recovery method changed) (→ needs_you)
 *   know   consequential, with no action the header proves is required: a new login, a security alert, a budget alert,
 *          a booking change, a support case or a reply on it, an advisory, a deprecation or a required migration
 *          (→ must_know)
 * There is deliberately no smaller demand. A subject saying "received", "case opened", "routine" or "notification" is
 * not evidence that nobody needs to look; only verified state (the user's own word, later a verified fact) is.
 * Several families take the strongest. A family this table does not know is "act". A model's "consequential" verdict
 * on a subject no family matched ("unclassified") is "know": the model was asked whether it matters, not what it asks.
 */
export type Demand = "act" | "know";
const FAMILY_DEMAND: Record<string, Demand> = {
  payment_failure: "act", account_past_due: "act", suspension_risk: "act", action_required: "act", security_violation: "act", account_control_change: "act",
  action_advised: "know", security_alert: "know", auth_security: "know", budget_threshold: "know", booking_change: "know",
  support_case_reply: "know", support_case_opened: "know", deprecation: "know", unclassified: "know",
  registration_pending: "know", event_reminder: "know", payment_partial: "act", payment_refund: "know",
  payment_due: "know", deposit_paid: "know", payment_requested: "know", payment_notice: "know", security_urgent: "act",
};

/**
 * Phase 3G grouping: families that describe one real-world loop with the same sender. Notices of one group from one
 * organisation within a few days are one Situation (a reset request and the reset itself; a past-due notice and the
 * suspension it threatens; two severities of one security finding). The correlator applies the time window.
 */
export type FamilyGroup = "billing" | "signin" | "findings" | "cost";
const FAMILY_GROUP: Partial<Record<NoticeFamily, FamilyGroup>> = {
  payment_failure: "billing", account_past_due: "billing", suspension_risk: "billing", payment_partial: "billing", payment_refund: "billing", payment_due: "billing", deposit_paid: "billing", payment_requested: "billing", payment_notice: "billing",
  security_alert: "signin", auth_security: "signin", account_control_change: "signin",
  security_violation: "findings",
  budget_threshold: "cost",
};
export function familyGroupOf(families: string[]): FamilyGroup | null {
  const groups = [...new Set(families.map((f) => FAMILY_GROUP[f as NoticeFamily]).filter((g): g is FamilyGroup => g !== undefined))];
  return groups.length === 1 ? groups[0]! : null; // mixed groups never key
}
/**
 * The families vNext files a notice under (audit 2026-11-05, P8). classifyAutomated keeps "account_past_due" on "your
 * payment is due in 5 days" because Tidy's protection reads it (apps/web semantics.ts: never noise); vNext's own
 * placement does not: a bill that is due soon, and not past due by its own words, is due soon.
 */
export function noticeFamiliesOf(rawSubject: string, families: NoticeFamily[]): NoticeFamily[] {
  const subject = rawSubject.replace(/[‘’]/g, "'");
  const dueSoonOnly = families.includes("payment_due") && !PAST_DUE_RE.test(subject) && !/\bnow due\b/i.test(subject);
  const out = dueSoonOnly ? families.filter((f) => f !== "account_past_due") : families;
  // Security tier (i): an alert or sign-in notice whose own words say the account is taken or must be secured now is
  // an action, not a "worth knowing". Only ever ADDS an "act" family (raising needs no proof); Tidy never sees it.
  const security = out.some((f) => SECURITY_FAMILIES.has(f));
  return security && !out.includes("security_urgent") && SECURITY_URGENT_RE.test(subject) && demandOf(out) !== "act" ? [...out, "security_urgent"] : out;
}

/**
 * Recovery 2026-11-05: three security tiers, from the vNext families and the subject only (no model, no body).
 *   urgent  (i)   act now: every security notice whose families ask the user to act (security_violation,
 *                 account_control_change, a lock or suspension, and security_urgent: "compromised", "unauthorized
 *                 sign-in", "secure your account now")
 *   review  (ii)  was this you? a suspicious or unrecognised sign-in, device or location, a blocked attempt, a reset
 *                 request, a password changed, updated or reset (the classic sign of a takeover: only the user knows
 *                 whether it was them), and any security notice that is not plainly routine
 *   info    (iii) routine activity the subject itself shows is protective or expected: 2FA turned on or added, a
 *                 sign-in confirmation, a security digest. Nothing else is assumed routine (pre-release S1).
 * Null for a notice with no security family. Placement only (clientProjection.ts): the attention level is unchanged,
 * so the invariant (never below must_know from headers) and Tidy's protection (classifyAutomated) are untouched.
 */
export type SecurityTier = "urgent" | "review" | "info";
const SECURITY_FAMILIES = new Set<string>(["security_violation", "security_alert", "account_control_change", "auth_security", "security_urgent"]);
const SECURITY_URGENT_RE = /\b(has|have|may have|might have) been (compromised|hacked|breached)\b|\b(account|password|credentials?)\b.{0,25}\b(compromised|hacked|stolen)\b|\bunauthori[sz]ed (access|sign[- ]?in|log[- ]?in|login|activity|change|use)\b|\bsecure your account (now|immediately|right away|today)\b|\b(changed|reset|removed|disabled|added|updated)( your ([\w'-]+ ){0,3}?password)? without (your )?(permission|consent|knowledge|authori[sz]ation)\b|\bsomeone (else )?(has |knows |used |may have )?(your password|signed in to your account|accessed your account)\b|\b(account|access) (has been |was |is (now )?)?(locked|frozen|suspended|disabled)\b/i;
const SECURITY_REVIEW_RE = /\bsuspicious\b|\bunusual\b|\bunrecogni[sz]ed\b|\bwas (this|it) you\b|\bnew (login|log[- ]in|sign[- ]?in|device|location|browser)\b|\bsign[- ]?in (attempt|from a new|blocked)\b|\b(attempt|login|sign[- ]?in)\b.{0,20}\bblocked\b|\b(reset|recovery) requested\b|\bdid you (just )?(sign|log)/i;
const SECURITY_INFO_RE = /\b(two[- ](factor|step)|2[- ]step|2fa|mfa|multi[- ]factor)( authentication| verification)? (was |has been |is |is now )?(turned on|enabled|added|activated|set up|on)\b|\b(successful|you(?:'ve| have)? signed in|you(?:'ve| have)? logged in|sign[- ]?in confirmation|login confirmation)\b|\bsecurity (digest|summary|report|check[- ]?up|newsletter)\b/i;
export function securityTierOf(rawSubject: string, families: string[]): SecurityTier | null {
  if (!families.some((f) => SECURITY_FAMILIES.has(f))) return null;
  // Tier (i) is exactly the security notices that ask the user to act (any "act" family with them: a lock is a suspension).
  if (demandOf(families) === "act") return "urgent";
  const subject = rawSubject.replace(/[‘’]/g, "'");
  // A password change or reset is never "routine" (SECURITY_INFO_RE's "successful" must not make it Handled).
  if (SECURITY_REVIEW_RE.test(subject) || PASSWORD_CHANGE_RE.test(subject) || /\bpassword (change|reset)\b/i.test(subject)) return "review";
  if (SECURITY_INFO_RE.test(subject)) return "info";
  return "review";   // no evidence it is routine: the user confirms it, never Handled by default
}
/**
 * Bookings (2026-11-12, behind `reconcile`): a subject that is plainly a booking, reservation or appointment
 * CONFIRMATION or REMINDER, and nothing else. An allow-list on purpose: "declined", "could not confirm", "waiting list",
 * "fee", "missed", "at risk", a change or a cancellation, and a bare "Your booking" are not timed (attention.ts).
 */
const BOOKING = "(?:bookings?|reservations?|appointments?)";
const BOOKING_CONFIRMED_RE = new RegExp(`\\b${BOOKING}\\b[^.!?]{0,60}\\b(?:is|are|has been|was)? ?confirmed\\b|\\b${BOOKING} confirmation\\b|\\bconfirmation of your ${BOOKING}\\b`, "i");
const BOOKING_REMINDER_RE = new RegExp(`\\b${BOOKING} reminder\\b|\\breminder\\b[^.!?]{0,40}\\b${BOOKING}\\b`, "i");
const BOOKING_NOT_PLAIN_RE = /n['’]t\b|\b(cannot|yet|only|once|if|or|reply|keep|documents?|forms?|bring|subject to|withdrawn|overbooked|sorry|closed|awaiting|laps\w*|given away|needed|second notice|deadline|skipped|sign|renew\w*|ends?|complete|settle|arrears|turned away|not|no|un\w+|declin\w*|den(y|ied)|reject\w*|fail\w*|could ?n['’]?t|problem|issue|error|waiting list|wait ?list|pending|fee|charge[ds]?|penalt\w*|releas\w*|outstanding|balance|overdue|past[- ]due|at risk|miss(ed|ing)?|no-show|cancel\w*|reschedul\w*|chang\w*|updat\w*|mov(e|ed)|postpon\w*|refund\w*|expir\w*|unless|action|required|urgent|final|last chance|verify|suspend\w*|pay\w*|deposit|invoice)\b|\?/i;
export function bookingSubjectKind(subject: string): "confirmation" | "reminder" | null {
  if (BOOKING_NOT_PLAIN_RE.test(subject)) return null;
  return BOOKING_REMINDER_RE.test(subject) ? "reminder" : BOOKING_CONFIRMED_RE.test(subject) ? "confirmation" : null;
}
export const strongerDemand = (a: Demand, b: Demand): Demand => (a === "act" || b === "act" ? "act" : "know");
export function demandOf(families: string[]): Demand {
  return families.map((f) => FAMILY_DEMAND[f] ?? "act").reduce(strongerDemand, "know");
}

/**
 * Local parts that are unmistakably machines, whatever the display name says: the no-reply forms (underscores
 * included), bounces and notification robots. Role addresses a person may write from (support@, info@, hello@,
 * billing@, team@) are deliberately NOT here: treating a person as a machine would judge their mail by its subject.
 */
const AUTOMATED_LOCAL_RE = /(^|[._+-])(no[._-]?reply|do[._-]?not[._-]?reply|donotreply|noreply|notifications?|notify|alerts?|mailer-daemon|postmaster|bounces?)([._+-]|$)/i;
export function isAutomatedAddress(address: string): boolean {
  return AUTOMATED_LOCAL_RE.test(address.split("@")[0] ?? "");
}

/** The sending organisation: the host without mail-infrastructure prefixes ("email.apple.com" and "apple.com" are one sender). */
// XAV-71 (release 104): a pure function of the address, asked about a million times in a ~1,000-message rebuild (every
// turn re-reads every sender's organisation): the answer is remembered. Bounded; same input, same answer.
const ORG_MEMO = new Map<string, string>();
export function senderOrg(address: string): string {
  const hit = ORG_MEMO.get(address);
  if (hit !== undefined) return hit;
  const org = senderOrgOf(address);
  if (ORG_MEMO.size >= 50_000) ORG_MEMO.clear();
  ORG_MEMO.set(address, org);
  return org;
}
function senderOrgOf(address: string): string {
  const host = (address.split("@")[1] ?? "").toLowerCase();
  const labels = host.split(".");
  // Keep three labels under a two-level public suffix ("mail.shop.co.uk" is "shop.co.uk", never "co.uk").
  const min = labels.length >= 2 && /^(co|com|org|net|gov|ac|edu)$/.test(labels[labels.length - 2]!) && labels[labels.length - 1]!.length === 2 ? 3 : 2;
  while (labels.length > min && /^(e?mail|mailer|notify|notifications?|updates?|news|info|em\d*|m|mg|send|bounce|calendar|user|platform|login|signin|accounts?|noreply|costalerts|builder)$/.test(labels[0]!)) labels.shift();
  return labels.join(".");
}

/** A reference keeps its whole token, letters included: "4821A7" is not "4821B9", "INV-2026-0001" is not "INV-2026-0002". */
const REF_RE = /\b(case|ticket|request|incident|order|booking|reservation|invoice)\s*(?:id|number|no\.?|#|:)?\s*#?\s*([A-Z0-9]+(?:[-\/][A-Z0-9]+)*(?: \d+)*)/gi;
const ACCOUNT_RE = /\bfor ((?:[a-z0-9-]+\.)+[a-z]{2,})\b/i;
const BILLING_RE = /\b(payment|invoice|billing|charge|subscription|renew)/i;

export type MachineKeyKind = "ref" | "billing" | "about" | "same" | "template";
/**
 * Phase 3G: the thing a lifecycle notice is about, read from a fixed lead-in ("Registration pending approval for X",
 * "Registration approved for X", "X is starting tomorrow", "Thank you for joining X"): the pending notice, its
 * approval and the reminder of the same event are one Situation. Only these lead-ins qualify; a subject without one
 * never groups on its remainder.
 */
const ABOUT_LEADS: RegExp[] = [
  /^\s*registration (?:pending approval|approved|confirmed|accepted|cancelled) for\s+(.+)$/i,
  /^\s*(?:thank you for (?:joining|registering for)|you(?:'re| are) (?:registered|confirmed) for|reminder:|new message in)\s+(.+)$/i,
  /^\s*(?:[\u{23F0}\u{1F514}\u{1F4C5}]\s*)?(.+?)\s+(?:is )?(?:starting|starts|begins|kicks off) (?:tomorrow|today|tonight|soon|in \d+ (?:hours?|days?))\b.*$/iu,
];
export function aboutOf(subject: string): string | null {
  for (const re of ABOUT_LEADS) {
    const m = subject.match(re);
    if (!m) continue;
    const words = m[1]!.toLowerCase().replace(/\(.*$/, "").split(/[^a-z0-9]+/).filter((w) => w.length > 1);
    if (words.length >= 3) return words.slice(0, 8).join(" ");
  }
  return null;
}
/**
 * Deterministic grouping key for a repetitive machine event, or null when there is none. Strongest first:
 *  - ref: a stable reference in the subject (case, ticket, order, invoice number, kept whole);
 *  - billing: a billing subject naming an account ("... for example.com"), per product of that sender when the
 *    subject names one ("Acme Workspace" and "Acme Domains" are two billing states);
 *  - same: a CONSEQUENTIAL notice groups only with an identical subject. Its numbers identify what it is about
 *    ("Invoice 101 is overdue" is not "Invoice 102 is overdue"), so they are never stripped;
 *  - template: routine mail with its volatile parts (versions, build numbers, counts) removed: seven builds of one
 *    app are one thing. Needs at least three real words, so a short or generic subject never groups.
 * Never applied to human mail, and never built from topic similarity.
 */
/** A subject that names a reference of its own (an invoice, a case, an order number), whatever its length. */
export const namesReference = (subject: string): boolean => /\b(invoice|inv|case|ticket|order|booking|reservation|request|incident)\b\s*(?:id|number|no\.?|#|:)?\s*#?\s*[A-Z0-9][A-Z0-9-]*\d/i.test(subject);
/**
 * Reconciliation (2026-11-12): the explicit references a subject names ("case 10000000001", "order AB-1234567"), for
 * joining mail about one matter across threads. Stricter than REF_RE on purpose: a reference word, then ONE token of
 * six digits or more with at most a short letter prefix. A bare number, a short number, a date ("booking 12/11/2026",
 * "request 2026-11-12", "request 20261112") or a number that runs on into a longer token is not an identity and yields nothing.
 */
const JOIN_REF_RE = /\b(case|ticket|request|incident|order|booking|reservation|invoice)\s*(?:id|number|no\.?|#|:)?\s*#?\s*([A-Z]{0,6}-?\d{6,})(?![\w\/-])/gi;
/**
 * Eight bare digits that read as a real calendar day (year first, day first or month first, years 1900-2099):
 * "request 20261112" is a meeting date, not a case number. Ambiguous, so it never joins. A number carrying the
 * sender's letter prefix ("INV-20261112") is an identifier the sender built on purpose and is kept.
 */
function isDateShaped(token: string): boolean {
  if (!/^\d{8}$/.test(token)) return false;
  const n = (from: number, to: number) => Number(token.slice(from, to));
  const real = (y: number, m: number, d: number) => y >= 1900 && y <= 2099 && m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
  return real(n(0, 4), n(4, 6), n(6, 8)) || real(n(4, 8), n(2, 4), n(0, 2)) || real(n(4, 8), n(0, 2), n(2, 4));
}
export const referencesOf = (subject: string): string[] => [...new Set([...subject.matchAll(JOIN_REF_RE)].filter((m) => !isDateShaped(m[2]!)).map((m) => `${m[1]!.toLowerCase()}:${m[2]!.toLowerCase()}`))];
export function machineKeyOf(author: string, subject: string): { key: string; kind: MachineKeyKind; product?: string[] } | null {
  const org = senderOrg(author);
  if (!org) return null;
  // Every reference in the subject is part of the key: "case 1 ... order 2" is not "case 1 ... order 3".
  const refs = [...subject.matchAll(REF_RE)].map((m) => `${m[1]!.toLowerCase()}:${m[2]!.toLowerCase().replace(/[\s\/]+/g, "-")}`).filter((r) => r.replace(/\D/g, "").length >= 4);
  if (refs.length) return { kind: "ref", key: `${org}|ref:${[...new Set(refs)].sort().join("+")}` };
  const account = subject.match(ACCOUNT_RE);
  if (account && BILLING_RE.test(subject)) {
    // The product the subject names: the first run of capitalised words that is not a lead-in ("Your", "Payment"),
    // cut to two words. Read from the subject, not from the sender's domain. Grouping only: nothing is settled on it.
    const runs = (subject.match(/\b[A-Z][\w-]+(?:\s+[A-Z][\w-]+)*/g) ?? []).map((r) => r.split(/\s+/).filter((w) => !/^(Your|The|Our|We|Payment|Action|Re|Fwd|Notice|Invoice|Billing|Receipt|Required|Advised|Failure|Failed|Declined|Received|Thank|You)$/.test(w)));
    const run = runs.find((w) => w.length >= 2) ?? runs.find((w) => w.length === 1); // Phase 3G: a one-word product still names the product
    const product = (run ?? []).slice(0, 2).join(" ").toLowerCase();
    return { kind: "billing", key: `${org}|billing:${product}:${account[1]!.toLowerCase()}`, product: (run ?? []).map((w) => w.toLowerCase()) };
  }
  const about = aboutOf(subject);
  if (about) return { kind: "about", key: `${org}|about:${about}` };
  const base = subject.toLowerCase().replace(/^\s*((re|fwd?|aw):\s*)+/i, "").replace(/\s+/g, " ").trim();
  const verdict = classifyAutomated(subject);
  const SKELETON_FAMILIES = ["deprecation"];
  if (verdict.cls === "AUTOMATED_CONSEQUENTIAL" && !verdict.families.some((f) => SKELETON_FAMILIES.includes(f))) return base.split(/[^a-z]+/).filter((w) => w.length > 2).length >= 3 ? { kind: "same", key: `${org}|same:${base}` } : null;
  const skeleton = base.replace(/\(\s*\d[\d.\s-]*\)/g, "(#)").replace(/\bv?\d+(\.\d+)+\b/g, "#").replace(/\d+/g, "#");
  const words = skeleton.split(/[^a-z#]+/).filter((w) => w.length > 2 && w !== "#");
  if (words.length < 3) return null;
  return { kind: "template", key: `${org}|sk:${skeleton}` };
}
export function machineKey(author: string, subject: string): string | null { return machineKeyOf(author, subject)?.key ?? null; }
