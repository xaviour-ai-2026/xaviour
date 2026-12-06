/**
 * Engagement-aware decisions (recovery 2026-11-05, "decisions, not email"): one assertion row per scenario of
 * src/api/scenarios.ts (engagement, candidate section, draft state, no reply wording where none is owed), then one
 * focused test per rule fix: the broadcast guard, "due in N days" is due soon (not past due), deposit receipts are
 * worth knowing, every notice family has a label, "may be asking" is Decide in both codes, a reply that asked back is
 * Waiting, a first contact is never drafted, and `draft.state` never promises what preparation would refuse.
 * Recovery 2026-11-05 (second pass): existing relationships through the cached Sent lookup (history, unknown, none) and
 * the three security tiers (only tier i in Now; levels and Tidy's families unchanged).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildScenarios, SCENARIO_SESSION } from "../src/api/scenarios.ts";
import { projectSituation, type SituationProjection } from "../src/clientProjection.ts";
import { explainAttention } from "../src/attention.ts";
import { classifyAutomated, demandOf, noticeFamiliesOf, securityTierOf } from "../src/consequence.ts";
import { openDecision, processPending } from "../src/orchestrator.ts";
import { prepare } from "../src/shadow/intake.ts";
import type { ExtractOutput } from "../src/stubModel.ts";
import type { Sys } from "../src/system.ts";
import { HOUR } from "../src/util.ts";

type Scen = ReturnType<typeof buildScenarios>;
const SELF = "sam@syncorp.example";
const silent = (): ExtractOutput => ({ asks: [], commitments: [], facts: [], answers: [], partyClaims: [] });
const sitOf = (sys: Scen, key: string) => sys.correlator.situationOf(sys.scenarioIds!.get(key) ?? sys.log.byObject(`scen-${key}`)!.id)!;
const card = (sys: Scen, key: string): SituationProjection => projectSituation(sys, SCENARIO_SESSION, sitOf(sys, key))!;
/** Wording that prompts or promises an email reply ("no reply expected" is the opposite, and allowed). */
const REPLY = /\breply to\b|\bprepares? (a |the )?(reply|draft)|\bdrafts? a reply|\bapprove it\b/i;

/** One more mail in the scenario mailbox, read with a scripted reading (like the fixture's own). */
function addMail(sys: Sys, m: { key: string; from: string; to?: string[]; subject: string; category: "human" | "sent" | "notification" | "newsletter"; hoursAgo: number; thread?: string; body?: string; reading?: Partial<ExtractOutput> }, judged?: "consequential" | "low_value"): void {
  const marker = `ZXSCEN-${m.key}.`;
  if (m.reading) {
    const prev = sys.model.extract.bind(sys.model);
    sys.model.extract = ((text: string, tokens: Parameters<typeof prev>[1]) => (text.includes(marker) ? { ...silent(), ...m.reading } : prev(text, tokens))) as typeof sys.model.extract;
  }
  sys.provider.put({ objectId: `scen-${m.key}`, source: "gmail", accountId: "acc-gmail", containerId: m.thread ?? `t-${m.key}`, kind: "message", author: m.from, participants: [m.from, ...(m.to ?? [SELF])],
    title: m.subject, body: `${m.body ?? "Automated message."} ${marker}`, occurredAt: new Date(sys.clock.nowMs() - m.hoursAgo * HOUR).toISOString() });
  const e = sys.provider.toEvent(`scen-${m.key}`);
  prepare(sys, e, m.category);
  const r = sys.log.ingest(e);
  if (judged && r.status === "accepted") sys.adjudications.set(r.event.id, judged);
  processPending(sys);
}

// key → [engagement, candidateSection, section, draft.state, reply wording allowed]. Recovery second pass: `signin`
// ("suspicious sign-in") is security tier (ii), so it moved from WORTH_KNOWING to DECIDE (v1 section unchanged).
const EXPECT: Record<string, [SituationProjection["engagement"], SituationProjection["candidateSection"], SituationProjection["section"], SituationProjection["draft"]["state"], boolean]> = {
  hike: ["unsolicited", "HANDLED", "Waiting", "none", false],
  intro: ["first_contact", "DECIDE", "Decide", "none", true], // "deserves your reply" is the decision, not a promise
  residency: ["established", "NOW", "Today", "ready", true],
  photos: ["replied", "WAITING", "Waiting", "none", false],
  ship: ["notice", "HANDLED", "Tidy", "none", false],
  payfail: ["obligation", "NOW", "Today", "none", false],
  signin: ["obligation", "DECIDE", "Today", "none", false],
  bill: ["obligation", "WORTH_KNOWING", "Today", "none", false],
  roadmap: ["uncertain", "DECIDE", "Decide", "none", false],
  news: ["notice", "HANDLED", "Tidy", "none", false],
  promo: ["notice", "HANDLED", "Tidy", "none", false],
  regular: ["established", "NOW", "Today", "none", true], // written to 40 days ago: the draft rules decide (no verified answer)
  unchecked: ["uncertain", "DECIDE", "Decide", "none", false],
  cold: ["first_contact", "DECIDE", "Decide", "none", true],
  "sec-urgent": ["obligation", "NOW", "Today", "none", false],
  "sec-review": ["obligation", "DECIDE", "Today", "none", false],
  "sec-info": ["notice", "HANDLED", "Today", "none", false],
};

test("S1 every scenario: engagement, candidate section, section, draft state, and no reply wording where no reply is owed", () => {
  const sys = buildScenarios();
  for (const [key, [engagement, candidate, section, draft, replyOk]] of Object.entries(EXPECT)) {
    const c = card(sys, key === "photos" ? "photos-ask" : key);
    assert.deepEqual([c.engagement, c.candidateSection, c.section, c.draft.state], [engagement, candidate, section, draft], key);
    if (!replyOk) assert.doesNotMatch(`${c.recommendation.move} ${c.recommendation.approve ?? ""}`, REPLY, key);
    assert.ok(c.recommendation.move.length > 0, key);
  }
  // The two halves of one conversation are one card.
  assert.equal(sitOf(sys, "photos-ask"), sitOf(sys, "photos-reply"));
});

test("S2 the moves are templated from the class: list mailing, first contact, uncertain, obligations by family", () => {
  const sys = buildScenarios();
  assert.match(card(sys, "hike").recommendation.move, /mailing list by trailfolk\.example.*no reply expected/);
  assert.equal(card(sys, "intro").recommendation.move, "First message from pau@ferrer-logistics.example: Schedule a call about the migration. Decide whether it deserves your reply.");
  assert.equal(card(sys, "roadmap").recommendation.move, "Iker Soto may be asking something; Xaviour isn't sure. Read it and tell Xaviour if it needs you.");
  assert.match(card(sys, "payfail").recommendation.move, /^Update the payment method on acme-cloud\.example's own site, then tell Xaviour/);
  assert.match(card(sys, "signin").recommendation.move, /northpeak\.example.*secure the account if it wasn't you/);
  assert.equal(card(sys, "bill").recommendation.move, "Pay on brightwater-energy.example's own site before 10 Oct, unless it is paid automatically.");
  assert.match(card(sys, "residency").recommendation.move, /^Review the reply Xaviour prepared for Marta Vidal/);
  assert.equal(card(sys, "photos-ask").waiting?.on, "Elena Ruiz");
  // Draft reasons, in closed codes.
  assert.deepEqual(["intro", "roadmap", "payfail", "hike"].map((k) => card(sys, k).draft.why), ["FIRST_CONTACT", "UNCERTAIN", "NOT_A_CONVERSATION", "NOT_A_CONVERSATION"]);
});

test("S3 broadcast guard (audit fix 2): only while the organisation sends only machine mail and the user never wrote to it", () => {
  const sys = buildScenarios();
  assert.equal(sys.store.get(sitOf(sys, "hike")).stateCause, "NOTHING_OWED", "the list mailing's call to action is owed to nobody");
  // Once the user has written to someone at trailfolk.example, Lena's message is a conversation again: her ask is open.
  addMail(sys, { key: "to-trailfolk", from: SELF, to: ["guide@trailfolk.example"], subject: "Route question", category: "sent", hoursAgo: 2, body: "Is the ridge route open?" });
  addMail(sys, { key: "hike-2", from: "lena@trailfolk.example", subject: "Saturday ridge hike: are you in?", category: "human", hoursAgo: 1, thread: "t-hike", body: "Can you make it?" });
  const c = card(sys, "hike");
  assert.deepEqual([c.engagement, c.reasonCode, c.candidateSection], ["established", "OPEN_ASK", "NOW"]);
});

test("S4 'due in N days' is due soon, not past due (consequence.ts:27), and Tidy's family input is unchanged", () => {
  const fam = (s: string) => noticeFamiliesOf(s, classifyAutomated(s).families);
  assert.deepEqual(fam("Your Brightwater bill is due in 5 days"), ["payment_due"]);
  assert.deepEqual(fam("Your payment is due in 5 days"), ["payment_due"]);
  assert.deepEqual(fam("Payment due by Friday"), ["payment_due"]);
  assert.equal(demandOf(["payment_due"]), "know");
  // Still past due by its own words, and "now due" is due now.
  assert.ok(fam("Invoice INV-2026-0001 is overdue: payment due in 5 days").includes("account_past_due"));
  assert.deepEqual(fam("Your payment is now due"), ["account_past_due"]);
  assert.deepEqual(fam("Payment due: invoice 4471"), ["account_past_due"]);
  // Tidy (apps/web semantics.ts) reads classifyAutomated directly: its protective family is still there.
  assert.ok(classifyAutomated("Your payment is due in 5 days").families.includes("account_past_due"));
});

test("S5 deposit receipts are worth knowing, not 'act' (consequence.ts:42,129); failure or remainder words keep a part payment", () => {
  const fam = (s: string) => classifyAutomated(s).families;
  // 2026-11-13: "Payment for deposit #…" was pinned here as a receipt. The owner's three stored mails of that shape carry
  // body evidence payment_status unknown, beside a booking still pending: the subject states no payment. A payment notice.
  assert.deepEqual(fam("Payment for deposit #1000042 on booking #k00abc1"), ["payment_notice"]);
  assert.deepEqual(fam("Deposit received for your booking"), ["deposit_paid"]);
  assert.equal(demandOf(fam("Payment for deposit #1000042 on booking #k00abc1")), "know");
  assert.equal(demandOf(fam("Deposit received for your booking")), "know");
  assert.ok(fam("Action Required: Payment failed for deposit #1000033 on booking #y00xyz2").includes("payment_partial"));
  assert.ok(fam("Deposit received; remaining balance due on arrival").includes("payment_partial"));
  assert.equal(demandOf(fam("Deposit received; remaining balance due on arrival")), "act");
  const sys = buildScenarios();
  addMail(sys, { key: "deposit", from: "no-reply@kobu.example", subject: "Payment for deposit #1000042 on booking #k00abc1", category: "notification", hoursAgo: 1 });
  addMail(sys, { key: "receipt", from: "no-reply@harbourstay.example", subject: "Deposit received for your booking", category: "notification", hoursAgo: 1 });
  const c = card(sys, "deposit"), r = card(sys, "receipt");
  assert.deepEqual([c.reasonCode, c.candidateSection, c.reason], ["NOTICE_KNOW", "WORTH_KNOWING", "A deposit payment notice, not confirmed as paid. Worth knowing; nothing to decide."]);
  assert.deepEqual([r.reasonCode, r.candidateSection, r.reason], ["NOTICE_KNOW", "WORTH_KNOWING", "A deposit was paid. Worth knowing; nothing to decide."]);
});

test("S6 every notice family has a label: no 'A consequential notice' for part payments, refunds, model-judged or new families", () => {
  const sys = buildScenarios();
  addMail(sys, { key: "part", from: "no-reply@shop.example", subject: "Part payment received for order 88123", category: "notification", hoursAgo: 1 });
  addMail(sys, { key: "refund", from: "no-reply@store.example", subject: "Your refund has been processed", category: "notification", hoursAgo: 1 });
  addMail(sys, { key: "unclassified", from: "no-reply@launch.example", subject: "Something new from Launchpad", category: "notification", hoursAgo: 1 }, "consequential");
  for (const [key, label] of [["part", "A part payment; a balance may remain"], ["refund", "A refund or reversal"], ["unclassified", "Xaviour judged this worth knowing from its subject"], ["bill", "A bill is due soon"]]) {
    const c = card(sys, key!);
    assert.ok(c.reason.startsWith(label!), `${key}: ${c.reason}`);
    assert.doesNotMatch(c.reason, /A consequential notice/, key);
  }
});

test("S7 'may be asking' is Decide in both section and candidateSection, and is never drafted", () => {
  const sys = buildScenarios();
  const c = card(sys, "roadmap");
  assert.deepEqual([c.section, c.candidateSection, c.reasonCode, c.draft], ["Decide", "DECIDE", "OPEN_ASK", { state: "none", why: "UNCERTAIN" }]);
  openDecision(sys, sitOf(sys, "roadmap"));
  assert.equal(card(sys, "roadmap").preparedAction, null);
});

test("S8 replied: asking back is Waiting on them; their answer, or a plain answer from the user, is Handled", () => {
  const sys = buildScenarios();
  assert.equal(sys.store.get(sitOf(sys, "photos-ask")).stateCause, "ASKED_BACK");
  // Elena answers the user's question: nothing is open either way.
  addMail(sys, { key: "photos-ok", from: "elena.ruiz@mailbox.example", subject: "Re: Photos from Sunday", category: "human", hoursAgo: 1, thread: "t-photos", body: "Yes, got them all. Thanks!", reading: silent() });
  assert.deepEqual([card(sys, "photos-ask").candidateSection, card(sys, "photos-ask").engagement], ["HANDLED", "replied"]);
  // The user simply answers (no question back): handled, never another reply prompt.
  addMail(sys, { key: "addr-ask", from: "elena.ruiz@mailbox.example", subject: "Your new address?", category: "human", hoursAgo: 6, thread: "t-addr", body: "What is your new address?", reading: { asks: [{ topics: [], what: "Share the new address", dueStated: false }] } });
  assert.equal(card(sys, "addr-ask").reasonCode, "OPEN_ASK");
  addMail(sys, { key: "addr-reply", from: SELF, to: ["elena.ruiz@mailbox.example"], subject: "Re: Your new address?", category: "sent", hoursAgo: 5, thread: "t-addr", body: "It is on the shared note.", reading: silent() });
  const c = card(sys, "addr-ask");
  assert.deepEqual([c.candidateSection, c.engagement], ["HANDLED", "replied"]);
  assert.doesNotMatch(c.recommendation.move, REPLY);
});

test("S9 a first contact is the user's call: opening the card drafts nothing, and the card says so", () => {
  const sys = buildScenarios();
  const before = sys.proposals.all(sitOf(sys, "intro")).length;
  openDecision(sys, sitOf(sys, "intro"));
  assert.equal(sys.proposals.all(sitOf(sys, "intro")).length, before, "no proposal");
  assert.equal(sys.store.get(sitOf(sys, "intro")).stateCause, "FIRST_CONTACT");
  assert.deepEqual(card(sys, "intro").draft, { state: "none", why: "FIRST_CONTACT" });
});

test("S10 draft.state is honest: 'possible' exactly when opening prepares a reply; 'none' with a reason when it would not", () => {
  const sys = buildScenarios();
  // Marta follows up on the same question: the prepared reply goes stale; the approved residency note still answers it.
  addMail(sys, { key: "res-2", from: "marta@caldera-bank.example", to: [SELF, "iker@syncorp.example"], subject: "Re: Data residency question CB-4471", category: "human", hoursAgo: 1, thread: "t-res",
    body: "And the backups, where are they stored? CB-4471", reading: { asks: [{ topics: ["data_location"], what: "Confirm where backups are stored", dueStated: false }] } });
  // Elena (known, personal) asks something no fact answers.
  addMail(sys, { key: "dinner", from: "elena.ruiz@mailbox.example", subject: "Dinner on Friday?", category: "human", hoursAgo: 1, body: "Are you free for dinner on Friday?", reading: { asks: [{ topics: [], what: "Say if free for dinner Friday", dueStated: false }] } });
  const res = card(sys, "residency"), dinner = card(sys, "dinner");
  assert.deepEqual([res.draft, res.engagement, res.candidateSection], [{ state: "possible", why: null }, "established", "NOW"]);
  assert.match(res.recommendation.move, /^Reply to Marta Vidal\. Open the card: Xaviour prepares the reply/);
  assert.deepEqual([dinner.draft, dinner.engagement, dinner.candidateSection], [{ state: "none", why: "NO_VERIFIED_ANSWER" }, "established", "NOW"]);
  assert.match(dinner.recommendation.move, /^Reply to Elena Ruiz yourself/);
  assert.doesNotMatch(`${dinner.recommendation.move} ${dinner.recommendation.approve}`, /prepares|Opening prepares/);
  // The property, over every open ask on the canvas: open each card and compare with what it promised.
  for (const s of sys.store.all(SCENARIO_SESSION)) {
    const c = projectSituation(sys, SCENARIO_SESSION, s.id);
    if (!c || c.reasonCode !== "OPEN_ASK" || c.preparedAction) continue;
    openDecision(sys, s.id);
    const after = projectSituation(sys, SCENARIO_SESSION, s.id)!;
    assert.equal(after.preparedAction !== null, c.draft.state === "possible", `${c.title}: promised ${c.draft.state}/${c.draft.why}`);
  }
});

test("S11 existing relationships: Sent history makes a contact established (draft rules apply); a failed lookup is 'unknown', never 'never'", () => {
  const sys = buildScenarios();
  const regular = card(sys, "regular");
  assert.deepEqual([regular.engagement, regular.relationship, regular.draft, regular.reasonCode], ["established", { basis: "history" }, { state: "none", why: "NO_VERIFIED_ANSWER" }, "OPEN_ASK"]);
  assert.notEqual(sys.store.get(sitOf(sys, "regular")).stateCause, "FIRST_CONTACT");
  assert.match(regular.recommendation.move, /^Reply to nora@harbourline\.example yourself/);
  // History is evidence of a relationship, not a reason to reply: the same contact's FYI owes nothing.
  addMail(sys, { key: "regular-fyi", from: "nora@harbourline.example", subject: "Office closed on Monday", category: "human", hoursAgo: 1, body: "Just so you know, we are closed on Monday.", reading: silent() });
  const fyi = card(sys, "regular-fyi");
  assert.notEqual(fyi.reasonCode, "OPEN_ASK");
  assert.ok(["HANDLED", "WAITING"].includes(fyi.candidateSection), fyi.candidateSection);
  // The very same sender when the lookup fails: honest "Xaviour couldn't check", Decide, no draft, never "first".
  const failed = buildScenarios(undefined, { sentLookup: { "nora@harbourline.example": "fail" } });
  const f = card(failed, "regular");
  assert.deepEqual([f.engagement, f.candidateSection, f.section, f.relationship, f.draft], ["uncertain", "DECIDE", "Decide", { basis: "unknown" }, { state: "none", why: "RELATIONSHIP_UNKNOWN" }]);
  assert.match(f.recommendation.move, /couldn't check whether you've written to them before/);
  assert.doesNotMatch(`${f.recommendation.move} ${f.reason}`, /first|never/i);
  openDecision(failed, sitOf(failed, "regular"));
  assert.equal(card(failed, "regular").preparedAction, null, "nothing is drafted to someone Xaviour could not check");
  // The scenario's own failing sender reads the same; the lookup said "never" for Pau and Tom: first contact, basis none.
  assert.deepEqual(card(sys, "unchecked").relationship, { basis: "unknown" });
  assert.deepEqual([card(sys, "intro").relationship, card(sys, "cold").relationship], [{ basis: "none" }, { basis: "none" }]);
  // Without the lookup (a build before migration 0022): the synced mail alone, as before: Nora is a first contact.
  const before = buildScenarios(undefined, { noLookup: true });
  assert.deepEqual([card(before, "regular").engagement, card(before, "regular").relationship], ["first_contact", { basis: "none" }]);
  // The other bases: the user's own organisation, a relationship Xaviour holds, mail the user sent in the synced window.
  assert.deepEqual([card(sys, "roadmap").relationship, card(sys, "residency").relationship, card(sys, "photos-ask").relationship], [{ basis: "same_org" }, { basis: "contact" }, { basis: "recent" }]);
  assert.equal(card(sys, "payfail").relationship, null, "an organisation's notice is not about a person");
});

test("S12 security tiers: only (i) is in Now; (ii) 'was this you?' is Decide with a review action; (iii) is handled; levels and Tidy's families unchanged", () => {
  const tier = (s: string) => securityTierOf(s, noticeFamiliesOf(s, classifyAutomated(s).families));
  assert.deepEqual([
    "Your Lumen password was changed without your permission", "Your account may have been compromised", "Two-factor authentication was disabled", "Unauthorized access to your account was detected",
    "Security alert: suspicious sign-in blocked", "New login to Tracker", "Unusual sign-in activity on your account", "Password reset requested", "Security alert",
    "Two-factor authentication was added", "Your weekly invoice",
  ].map(tier), ["urgent", "urgent", "urgent", "urgent", "review", "review", "review", "review", "review", "info", null]);
  // Pre-release S1: a password change is never assumed to be the user's own. Unauthorised → act now; otherwise the user
  // confirms it (Review, "It was me"); a security notice with no routine evidence is Review too, never Handled.
  assert.deepEqual(["Your password was changed without your consent", "Password updated", "Your password has been reset", "Security alert: your password was changed",
    "Your Lumen password was changed", "Two-factor authentication was changed"].map(tier), ["urgent", "review", "review", "review", "review", "review"]);
  const sys = buildScenarios();
  const [u, r, i] = ["sec-urgent", "sec-review", "sec-info"].map((k) => card(sys, k));
  assert.deepEqual([u!.candidateSection, u!.attentionLevel, u!.reasonCode], ["NOW", "NEEDS_YOU", "NOTICE_ACTION"]);
  assert.match(u!.recommendation.move, /^Secure your lumen\.example account on their own site now/);
  assert.deepEqual([r!.candidateSection, r!.attentionLevel, r!.primaryAction?.label, r!.secondaryActions.map((a) => a.label)], ["DECIDE", "MUST_KNOW", "Check it was you", ["It was me"]]);
  assert.match(r!.reason, /Check that it was you\.$/);
  assert.deepEqual([i!.candidateSection, i!.attentionLevel, i!.engagement], ["HANDLED", "MUST_KNOW", "notice"]);
  assert.match(i!.reason, /routine security notification; nothing to do/);
  // Only tier (i) security cards are in the Dock's Today (NOW and WORTH_KNOWING).
  const today = sys.store.all(SCENARIO_SESSION).map((s) => projectSituation(sys, SCENARIO_SESSION, s.id)).filter((c) => c && ["NOW", "WORTH_KNOWING"].includes(c.candidateSection));
  assert.deepEqual(today.filter((c) => /sign-in|password|two-factor|security/i.test(c!.title)).map((c) => c!.title), ["Your Lumen password was changed without your permission"]);
  // "It was me" is the user's word: acknowledged, the card leaves Decide.
  const ack = r!.secondaryActions[0]!;
  assert.equal(ack.action, "acknowledge");
  // Tidy's protection reads classifyAutomated: the vNext-only family never reaches it, the protective ones still do.
  assert.ok(!classifyAutomated("Your Lumen password was changed without your permission").families.includes("security_urgent" as never));
  assert.ok(classifyAutomated("Two-factor authentication was disabled").families.includes("account_control_change"));
  assert.ok(classifyAutomated("Your account may have been compromised").families.includes("security_violation"));
  // The level is the attention boundary's, unchanged: tier (ii) and (iii) stay must-know (never quiet from headers).
  assert.equal(explainAttention(sys, sys.store.get(sitOf(sys, "sec-info"))).level, "must_know");
  assert.equal(demandOf(["security_urgent"]), "act");
});

test("pre-release S1: common password-change wordings are security notices for Review; advice, instructions and promotions are not", () => {
  const tier = (s: string, opts = {}) => securityTierOf(s, noticeFamiliesOf(s, classifyAutomated(s, opts).families));
  const changed = ["Your password has been successfully changed", "We've updated your password", "We’ve updated your password", "Your password was reset", "Your account password has changed",
    "Password successfully changed", "Your password was successfully reset", "Password change notification", "Your account password was recently changed", "Password reset successful",
    "Password change successful", "You changed your password", "Someone changed your password", "Your password change was successful", "Your password has successfully been changed",
    "Your password's been changed", "The password for your Microsoft account was changed", "Microsoft account password change", "We've reset your Netflix password", "Successfully changed password", "Netflix:  We've reset your password", "Alert - we've reset your password"];
  for (const s of changed) {
    assert.ok(classifyAutomated(s).families.includes("auth_security"), s);
    assert.equal(tier(s), "review", s);
  }
  // Unauthorised wording stays act-now (Today).
  for (const s of ["Your password has been changed without your permission", "Someone changed your password without your permission", "Your password was changed without authorization"]) assert.equal(tier(s), "urgent", s);
  // A security notice about a password change is never Handled, whatever else its subject says ("successful").
  for (const s of ["Security alert: successful password change", "Security alert: your password change was successful"]) assert.equal(tier(s), "review", s);
  // Not a change: tips, instructions, product names, policies and advice keep their verdict and get no security family.
  for (const s of ["5 tips for a stronger password", "How to reset your password", "Reset your password", "Update your password", "Change your password every 90 days",
    "Never forget a password again: 30% off our password manager", "Our password policy has changed", "Password manager update: new features", "Did you change your password? Here's how to stay safe",
    "Have you changed your password lately?", "You changed your password? Now turn on 2FA", "How we reset your password in 3 easy steps", "What happens after we reset your password",
    "We've updated your password manager", "We updated your password policy", "You've updated your password settings", "Product news: we've updated your password vault",
    "Tips for a painless password change", "Time for a password change", "How to make a password change", "The password for your Wi-Fi is reset in seconds with Vault"]) {
    assert.equal(classifyAutomated(s).cls === "AUTOMATED_CONSEQUENTIAL", false, s);
    assert.equal(tier(s), null, s);
  }
  // A promotion keeps only high-severity families, as for every medium notice.
  assert.equal(classifyAutomated("Your password has been successfully changed", { promo: true }).cls === "AUTOMATED_CONSEQUENTIAL", false);
});
