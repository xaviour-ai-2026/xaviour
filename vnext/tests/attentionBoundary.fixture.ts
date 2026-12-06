/**
 * Evaluation fixture for the attention boundary (Phase 3A): what is the SMALLEST useful obligation each kind of mail
 * puts on the user? Built by reading the meaningful subset of the frozen 100-event Gmail baseline by hand, then
 * rewriting every case with invented names, numbers, domains and wording: nothing here is copied from a mailbox.
 * Each case also carries variants the baseline did not contain, so the rules are tested as rules and not as a list
 * of known subjects. `category` is what the header-only pre-filter would say; `reading` is what the extraction
 * model would return for a person's message; `verdict` is the small model's answer for a subject no rule decides.
 * Groups: direct asks, consequential automated notices, security, billing, support cases, repetitive machine
 * events, user-owned outbound mail, true noise.
 * The invariant every case respects: header-only evidence may raise attention but never lowers a consequential notice
 * below must_know. Watching comes only from verified state (the user's own Sent mail, their word, their deferral).
 */
import type { ExtractOutput } from "../src/stubModel.ts";
import type { Attention } from "../src/types.ts";
import { MARTA, SELF } from "./fixture.ts";

export type Group = "direct_ask" | "automated_notice" | "security" | "billing" | "support_case" | "repetitive" | "own_outbound" | "noise";
export interface FixtureMail {
  from: string; subject: string; category: "human" | "sent" | "notification" | "newsletter" | "promo" | "commercial" | "signal_candidate";
  /** Hour of 2026-10-01 (the fixture's clock reads 09:00 that day). */
  at: number; to?: string[]; body?: string; thread?: string;
  reading?: Partial<ExtractOutput>; verdict?: "consequential" | "low_value";
  /** Carries one of the user's addresses in From but did not come from the connected mailbox's Sent mail. */
  notInSent?: boolean;
}
export interface FixtureCase { id: string; group: Group; what: string; mail: FixtureMail[]; expect: Attention; situations?: number; confirmed?: string[];
  /** Which mail's Situation `expect` is about (default: the last one). */
  look?: number;
  /** The user acknowledges every open notice before the level is read (verified state: their own word). */
  acknowledge?: boolean }

/** The user's second address: confirmed by them, its own mailbox not connected. */
export const ALT = "sam.rivera@syncorp-other.example";
const CLOUD = "health-noreply@cloud.example", BILL = "billing-noreply@mail.acme.example", SUPPORT = "no-reply-support@cloud.example";
const STORE = "no_reply@email.appstore.example", BUILDS = "testflight_no_reply@email.appstore.example", SIGNIN = "no-reply@signin.cloud.example";
const ask = (what: string): Partial<ExtractOutput> => ({ asks: [{ topics: [], what, dueStated: false }] });
const n = (from: string, subject: string, at = 8, extra: Partial<FixtureMail> = {}): FixtureMail => ({ from, subject, category: "notification", at, ...extra });

export const CASES: FixtureCase[] = [
  // ── Direct asks: a person wants something from the user ────────────────────────────────────────────────────────
  { id: "ask-1", group: "direct_ask", what: "a customer asks a question", expect: "needs_you",
    mail: [{ from: MARTA, subject: "Renewal terms", category: "human", at: 8, body: "Sam, could you confirm the renewal terms before Friday?", reading: ask("Confirm the renewal terms") }] },
  { id: "ask-2", group: "direct_ask", what: "a question the model missed (ask-omission guard)", expect: "needs_you",
    mail: [{ from: MARTA, subject: "Quick one", category: "human", at: 8, body: "Sam, could you send me the signed copy today?", reading: {} }] },
  { id: "ask-3", group: "direct_ask", what: "a person's FYI with nothing owed", expect: "watching",
    mail: [{ from: MARTA, subject: "Review went well", category: "human", at: 8, body: "Just letting everyone know the review went well.", reading: {} }] },
  { id: "ask-4", group: "direct_ask", what: "a question the user already answered from their own mailbox", expect: "quiet",
    mail: [{ from: MARTA, subject: "Renewal terms", category: "human", at: 7, thread: "t-a4", body: "Sam, could you confirm the renewal terms?", reading: ask("Confirm the renewal terms") },
      { from: SELF, subject: "Re: Renewal terms", category: "sent", at: 8, thread: "t-a4", to: [MARTA], body: "Confirmed, same terms as last year.", reading: {} }] },
  { id: "ask-5", group: "direct_ask", what: "a support agent (a person) asks the user a question", expect: "needs_you",
    mail: [{ from: "support@vendor.example", subject: "Re: Your request about export limits", category: "human", at: 8, body: "Could you tell us which workspace this concerns?", reading: ask("Say which workspace") }] },

  // ── Consequential automated notices: important is not always "needs you" ────────────────────────────────────────
  { id: "auto-1", group: "automated_notice", what: "an explicit action is required of the owner", expect: "needs_you",
    mail: [n(CLOUD, "[Action Required] Managed database minor versions deprecating on November 30, 2026 [Account: 000000000000]")] },
  { id: "auto-2", group: "automated_notice", what: "an advisory: recommended, not required", expect: "must_know",
    mail: [n(CLOUD, "[Action Advised] Test build configurations before the new default version")] },
  { id: "auto-3", group: "automated_notice", what: "a scheduled retirement weeks away, called routine: still shown", expect: "must_know",
    mail: [n(CLOUD, "[Notification] Upcoming routine retirement of your container tasks beginning Mon, 14 Dec 2026 19:00 GMT")] },
  { id: "auto-4", group: "automated_notice", what: "the same retirement, days away", expect: "must_know",
    mail: [n(CLOUD, "[Notification] Upcoming routine retirement of your container tasks beginning Tue, 6 Oct 2026 19:00 GMT")] },
  { id: "auto-5", group: "automated_notice", what: "a retirement the sender says needs no action: a header cannot prove that", expect: "must_know",
    mail: [n(CLOUD, "No action required: Legacy API v1 will be retired")] },
  { id: "auto-6", group: "automated_notice", what: "an end-of-support notice with no date and no demand", expect: "must_know",
    mail: [n(CLOUD, "Runtime 16 is reaching end-of-support")] },
  { id: "auto-6b", group: "automated_notice", what: "a migration that is required (a deprecation: shown, no decision claimed from the header)", expect: "must_know",
    mail: [n(CLOUD, "Migration required: move to API v2 before 1 December 2026")] },
  { id: "auto-6c", group: "automated_notice", what: "an end-of-life notice with imperative wording the rules do not know: shown, no decision claimed", expect: "must_know",
    mail: [n(CLOUD, "End of life: Runtime 16, upgrade your functions")] },
  { id: "auto-7", group: "automated_notice", what: "a flight change", expect: "must_know",
    mail: [n("no-reply@airline.example", "Your flight to Lisbon has been rescheduled", 8, { category: "signal_candidate" })] },
  { id: "auto-8", group: "automated_notice", what: "a spending alert", expect: "must_know",
    mail: [n("budgets@costalerts.cloud.example", "Cloud Budgets: Account 000000000000 has a budget exceeding your alert threshold")] },
  { id: "auto-9", group: "automated_notice", what: "a domain about to expire", expect: "needs_you",
    mail: [n("no-reply@registrar.example", "Your domain example.org is expiring in 3 days")] },
  { id: "auto-10", group: "automated_notice", what: "a subject no rule decides and nobody has judged", expect: "not_fully_understood",
    mail: [n("no-reply@bank.example", "Important information about your account")] },
  { id: "auto-11", group: "automated_notice", what: "the same, judged consequential by the small model: no stated demand", expect: "must_know",
    mail: [n("no-reply@bank.example", "Important information about your account", 8, { verdict: "consequential" })] },
  { id: "auto-12", group: "automated_notice", what: "the same, judged routine by the small model", expect: "quiet",
    mail: [n("no-reply@bank.example", "Important information about your account", 8, { verdict: "low_value" })] },

  // ── Security ───────────────────────────────────────────────────────────────────────────────────────────────────
  { id: "sec-1", group: "security", what: "an unresolved violation", expect: "needs_you", mail: [n("no-reply@warehouse.example", "[Trust Center] 2 high security violations found")] },
  { id: "sec-2", group: "security", what: "possible unresolved risks", expect: "needs_you", mail: [n("workspace-noreply@suite.example", "[Notice] Possible unresolved security risks in your Admin Console")] },
  { id: "sec-3", group: "security", what: "unauthorised access", expect: "needs_you", mail: [n("no-reply@bank.example", "Unauthorized access to your account was detected")] },
  { id: "sec-4", group: "security", what: "exposed credentials", expect: "needs_you", mail: [n("no-reply@codehost.example", "We found an exposed secret in one of your repositories")] },
  { id: "sec-5", group: "security", what: "a new login", expect: "must_know", mail: [n("security@updates.tracker.example", "New login to Tracker")] },
  { id: "sec-6", group: "security", what: "a password change", expect: "must_know", mail: [n(SIGNIN, "Password updated")] },
  { id: "sec-7", group: "security", what: "a reset request", expect: "must_know", mail: [n(SIGNIN, "Password reset requested")] },
  { id: "sec-8", group: "security", what: "a suspicious sign-in", expect: "must_know", mail: [n("no-reply@accounts.suite.example", "Security alert: suspicious sign-in blocked")] },
  { id: "sec-9", group: "security", what: "an alert that also reports a violation takes the stronger demand", expect: "needs_you", mail: [n("no-reply@accounts.suite.example", "Security alert: your account may have been compromised")] },
  { id: "sec-10", group: "security", what: "a security notice forged from the user's own address", expect: "must_know", mail: [n(SELF, "Security alert: your password was changed", 8, { notInSent: true })] },
  { id: "sec-11", group: "security", what: "a sign-in code the user asked for", expect: "quiet", mail: [n("noreply@platform.forest.example", "Your Forest sign-in code")] },

  // ── Billing ────────────────────────────────────────────────────────────────────────────────────────────────────
  { id: "bill-1", group: "billing", what: "a payment was declined", expect: "needs_you", mail: [n(BILL, "Acme Workspace: Payment was declined for example.org")] },
  { id: "bill-2", group: "billing", what: "declined, then received for the same account from the same sender (Phase 3G lifecycle): superseded, handled", expect: "quiet", situations: 1,
    mail: [n(BILL, "Acme Workspace: Payment was declined for example.org", 6), n(BILL, "Acme Workspace: We've received your payment for example.org", 7), n(BILL, "Acme Workspace: Your invoice is available for example.org", 8)] },
  { id: "bill-3", group: "billing", what: "declined, then only a part payment (judged consequential): the decline still needs the user", expect: "needs_you",
    mail: [n(BILL, "Acme Workspace: Payment was declined for example.org", 6), n(BILL, "Partial payment received for Acme Workspace, balance still due for example.org", 7, { verdict: "consequential" })] },
  { id: "bill-3b", group: "billing", what: "the same part payment before anyone judged it: Phase 3G: a part payment is a consequential notice of its own, it needs the user", expect: "needs_you",
    mail: [n(BILL, "Acme Workspace: Payment was declined for example.org", 6), n(BILL, "Partial payment received for Acme Workspace, balance still due for example.org", 7)] },
  { id: "bill-4", group: "billing", what: "declined, then a payment received for another product: two states, the decline untouched", expect: "needs_you", look: 0, situations: 2,
    mail: [n(BILL, "Acme Workspace: Payment was declined for example.org", 6), n(BILL, "Acme Domains: We've received your payment for example.org", 7)] },
  { id: "bill-5", group: "billing", what: "an account past due", expect: "needs_you", mail: [n("cloud-noreply@cloud.example", "Action required: your billing account 0A1B2C-3D4E5F is past due or has invalid payment information.")] },
  { id: "bill-6", group: "billing", what: "a project at risk of suspension", expect: "needs_you", mail: [n("cloud-noreply@cloud.example", "Your Project: Example App is at risk of suspension")] },
  { id: "bill-7", group: "billing", what: "an invoice is available", expect: "quiet", mail: [n("invoicing@cloud.example", "Cloud Services Tax Invoice Available")] },
  { id: "bill-8", group: "billing", what: "a routine renewal", expect: "quiet", mail: [n("no-reply@notify.mailbox.example", "Subscription has been renewed")] },
  { id: "bill-9", group: "billing", what: "a payment received with no earlier problem", expect: "quiet", mail: [n(BILL, "Acme Workspace: We've received your payment for example.org")] },
  { id: "bill-10", group: "billing", what: "a real payment failure inside promotional mail", expect: "needs_you", mail: [n("offers@shop.example", "Payment declined for your subscription", 8, { category: "promo" })] },

  // ── Support cases ──────────────────────────────────────────────────────────────────────────────────────────────
  { id: "case-1", group: "support_case", what: "a case the user opened, no reply yet: shown, never followed silently from its header", expect: "must_know", mail: [n(SUPPORT, "Cloud Support: You have opened a new Support case: 100000000000001")] },
  { id: "case-2", group: "support_case", what: "a reply on the case (the subject cannot say whether it asks something)", expect: "must_know", situations: 1,
    mail: [n(SUPPORT, "Cloud Support: You have opened a new Support case: 100000000000001", 6), n(SUPPORT, "[Case 100000000000001] New correspondence added", 7), n(SUPPORT, "RE:[CASE 100000000000001] Quota increase: Model service", 8)] },
  { id: "case-3", group: "support_case", what: "the vendor reports the case resolved: a hint, shown, not closed", expect: "quiet", situations: 1,
    mail: [n(SUPPORT, "Cloud Support: You have opened a new Support case: 100000000000001", 6), n(SUPPORT, "Your case 100000000000001 has been resolved", 8)] },
  { id: "case-4", group: "support_case", what: "two cases stay two things", expect: "must_know", situations: 2,
    mail: [n(SUPPORT, "[Case 100000000000001] New correspondence added", 7), n(SUPPORT, "[Case 100000000000002] New correspondence added", 8)] },
  { id: "case-5", group: "support_case", what: "an acknowledgement no rule decides: not understood until judged, never quiet", expect: "not_fully_understood", mail: [n("noreply@platform.forest.example", "We have received your support request #1585")] },
  { id: "case-6", group: "support_case", what: "a ticket acknowledgement that carries a demand the rules do not know: shown, never followed silently", expect: "must_know", mail: [n(SUPPORT, "Your support ticket was created: we need more information from you")] },
  { id: "case-7", group: "support_case", what: "an account-change acknowledgement", expect: "not_fully_understood", mail: [n("no-reply@bank.example", "We received your request to close your account")] },
  { id: "case-8", group: "support_case", what: "a case the user opened, then the user acknowledges it: followed, not shown", expect: "watching", acknowledge: true, mail: [n(SUPPORT, "Cloud Support: You have opened a new Support case: 100000000000001")] },

  // ── Repetitive machine events: one current state, not a pile ───────────────────────────────────────────────────
  { id: "rep-1", group: "repetitive", what: "seven test builds of one app", expect: "quiet", situations: 1,
    mail: ["2.1.0 (20260926.1)", "2.1.0 (20260926.2)", "2.1.0 (20260926.3)", "2.1.1 (20260928)", "2.1.1 (20260929)", "2.1.1 (20260930.1)", "2.1.2 (20261001)"].map((b, i) => n(BUILDS, `ExampleApp ${b} for iOS is now available to test.`, 1 + i, { category: "human" })) },
  { id: "rep-2", group: "repetitive", what: "three sign-in links", expect: "quiet", situations: 1, mail: [6, 7, 8].map((h) => n("noreply@platform.forest.example", "Your sign-in link for Forest", h)) },
  { id: "rep-3", group: "repetitive", what: "three identical review outcomes judged consequential: one surface", expect: "must_know", situations: 1,
    mail: [6, 7, 8].map((h) => n(STORE, "Review of your ExampleApp (iOS) submission is complete.", h, { verdict: "consequential" })) },
  { id: "rep-4", group: "repetitive", what: "a failure among routine repeats is not hidden by them", expect: "needs_you",
    mail: [n(BILL, "Acme Workspace: Your invoice is available for example.org", 6), n(BILL, "Acme Workspace: Payment was declined for example.org", 7), n(BILL, "Acme Workspace: Your invoice is available for example.org", 8)] },

  // ── User-owned outbound mail ───────────────────────────────────────────────────────────────────────────────────
  { id: "own-1", group: "own_outbound", what: "the user asked someone something (Sent mail)", expect: "watching",
    mail: [{ from: SELF, subject: "Figures", category: "sent", at: 8, to: [MARTA], body: "Marta, could you send the figures?", reading: ask("Send the figures") }] },
  { id: "own-2", group: "own_outbound", what: "the user's own mail with nothing asked", expect: "quiet",
    mail: [{ from: SELF, subject: "Notes", category: "sent", at: 8, to: ["notes@syncorp.example"], body: "Notes from today.", reading: {} }] },
  { id: "own-3", group: "own_outbound", what: "outreach from the user's confirmed second address (Phase 3G): their own, waiting on the editor", expect: "watching", confirmed: [ALT],
    mail: [{ from: ALT, subject: "One developer built an app for drivers", category: "human", at: 8, to: ["editor@dailypost.example"], body: "Hello, could we meet for a fifteen minute demo next week?", reading: ask("Meet for a demo") }] },
  { id: "own-4", group: "own_outbound", what: "the same mail when the address was never confirmed: a stranger's request", expect: "needs_you",
    mail: [{ from: ALT, subject: "One developer built an app for drivers", category: "human", at: 8, to: ["editor@dailypost.example"], body: "Hello, could we meet for a fifteen minute demo next week?", reading: ask("Meet for a demo") }] },
  { id: "own-5", group: "own_outbound", what: "a customer's open question is not hidden by an unproven 'reply' from the user's address", expect: "needs_you", confirmed: [ALT],
    mail: [{ from: MARTA, subject: "Budget", category: "human", at: 7, thread: "t-o5", body: "Sam, could you approve the budget before Friday?", reading: ask("Approve the budget") },
      { from: ALT, subject: "Re: Budget", category: "human", at: 8, thread: "t-o5", to: [MARTA], body: "Approved.", reading: { answers: [] } }] },
  { id: "own-6", group: "own_outbound", what: "a forged demand from the user's own primary address", expect: "not_fully_understood",
    mail: [{ from: SELF, subject: "Deposit", category: "human", at: 8, notInSent: true, to: ["third@elsewhere.example"], body: "Wire the deposit to the new account today.", reading: ask("Wire the deposit") }] },

  // ── True noise ─────────────────────────────────────────────────────────────────────────────────────────────────
  { id: "noise-1", group: "noise", what: "a network digest", expect: "quiet", mail: [n("messages-noreply@network.example", "Someone at Example Corp you may know", 8, { category: "newsletter" })] },
  { id: "noise-2", group: "noise", what: "a monthly newsletter", expect: "quiet", mail: [n("newsletter@vpn.example", "Here's your September newsletter")] },
  { id: "noise-3", group: "noise", what: "an offer that 'expires'", expect: "quiet", mail: [n("offers@shop.example", "Last chance: your discount expires tomorrow", 8, { category: "promo" })] },
  { id: "noise-4", group: "noise", what: "an event reminder", expect: "quiet", mail: [n("builders@calendar.events.example", "Builder Day is starting tomorrow")] },
  { id: "noise-5", group: "noise", what: "a welcome mail", expect: "quiet", mail: [n("notifications@builder.cloud.example", "Welcome to the Builder community", 8, { category: "promo" })] },
  { id: "noise-6", group: "noise", what: "a terms update", expect: "quiet", mail: [n("no-reply@bank.example", "Updates to our Payment Processing Terms")] },
  { id: "noise-7", group: "noise", what: "no action required: maintenance completed", expect: "not_fully_understood", mail: [n(CLOUD, "No action required: maintenance completed")] },
];
