/**
 * Tidy count alignment (2026-09-06): the number the card promises is the
 * number the gate would move. The preview and the job snapshot share ONE
 * predicate that runs the real decision engine over index rows, so categories
 * the gate deterministically holds (protected sectors, settled records,
 * current notices, actionable mail, uncertain → Review) are never counted.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { IndexedMessage } from "./indexer";
import { buildDecisionContext, decideForLane, decideSafeNoise, eligibleSafeNoise, safeNoiseCategory, summarizeCleanup } from "./tidyEligibility";
import { buildTidyPlan } from "./tidyPlan";

const NOW = Date.now();
const daysAgo = (d: number) => new Date(NOW - d * 864e5).toISOString();
const row = (p: Partial<IndexedMessage> & { id: string; fromEmail: string; subject: string }): IndexedMessage => ({
  threadId: `t-${p.id}`, fromName: "", receivedAt: daysAgo(10), inInbox: true, unread: false, sentByMe: false,
  hasListUnsubscribe: true, isFromNoReply: false, labelIds: [], category: "promo", ...p,
});

const safe = [
  row({ id: "s1", fromEmail: "news@brandstore.example", fromName: "Brand Store", subject: "Weekend sale — 20% off everything" }),
  row({ id: "s2", fromEmail: "hello@serumco.example", fromName: "Serum Co", subject: "Introducing our new arrivals", category: "newsletter" }),
  row({ id: "s3", fromEmail: "digest@forum.example", fromName: "Forum", subject: "Your weekly digest", category: "newsletter" }),
];
const heldByGate = [
  row({ id: "h-travel", fromEmail: "offers@ryanair.com", fromName: "Ryanair", subject: "Your flight itinerary for Friday" }),                // protected sector (consequential subject)
  row({ id: "h-finance", fromEmail: "news@revolut.com", fromName: "Revolut", subject: "Your credit card statement is ready", category: "newsletter" }), // protected sector (consequential subject)
  row({ id: "h-record", fromEmail: "shop@retail.example", fromName: "Retail", subject: "Your order confirmation #12345", hasListUnsubscribe: false, category: "newsletter" }), // settled record
  row({ id: "h-current", fromEmail: "news@brand2.example", fromName: "Brand 2", subject: "Changes to your plan", receivedAt: daysAgo(2), category: "newsletter" }),  // current notice
  row({ id: "h-action", fromEmail: "billing@saas.example", fromName: "SaaS", subject: "Action required: update your payment method", category: "newsletter" }),      // actionable
  row({ id: "h-expired", fromEmail: "no-reply@accounts.example", fromName: "", subject: "Your verification code", category: "signal_candidate", receivedAt: daysAgo(5), hasListUnsubscribe: false, isFromNoReply: true }), // security
  row({ id: "h-uncertain", fromEmail: "maria@smallfirm.example", fromName: "Maria Lopez", subject: "Following up", hasListUnsubscribe: false, category: "newsletter" }), // uncertain → Review
];
const notCandidates = [
  row({ id: "n-archived", fromEmail: "news@brandstore.example", subject: "Weekend sale — 20% off everything", inInbox: false }),
  row({ id: "n-human", fromEmail: "olivia@outlook.com", fromName: "Olivia Byrne", subject: "Coffee next week?", hasListUnsubscribe: false, category: "human" }),
];

describe("tidy eligibility", () => {
  it("password-change notices are never cleanup candidates; a password-manager promotion still is (pre-release S1: no widening)", () => {
    const pw = ["Your password has been successfully changed", "We've updated your password", "Your password was reset", "Your account password has changed", "Password change notification"]
      .flatMap((subject, i) => [
        row({ id: `pw-n${i}`, fromEmail: "no-reply@accounts.example", subject, hasListUnsubscribe: false, isFromNoReply: true, category: "notification" }),
        row({ id: `pw-b${i}`, fromEmail: "news@brand.example", subject, category: "newsletter" }),
        row({ id: `pw-p${i}`, fromEmail: "offers@brand.example", subject, receivedAt: daysAgo(40) }),
      ]);
    const promo = row({ id: "pw-promo", fromEmail: "offers@vault.example", fromName: "Vault", subject: "Never forget a password again: 30% off our password manager" });
    const index = [...pw, promo];
    const dc = buildDecisionContext(index);
    assert.deepEqual(eligibleSafeNoise(index, dc).map((e) => e.m.id), ["pw-promo"]);
    for (const m of pw) assert.notEqual(decideForLane(m, dc, "reference").confidence, "high", m.id);
  });

  it("counts only inbox safe-noise candidates the engine rates HIGH right now", () => {
    const index = [...safe, ...heldByGate, ...notCandidates];
    const dc = buildDecisionContext(index);
    const ids = eligibleSafeNoise(index, dc).map((e) => e.m.id).sort();
    assert.deepEqual(ids, ["s1", "s2", "s3"]);
  });

  it("every deterministic gate hold is excluded from the preview — and is still a candidate by category (the old, optimistic count)", () => {
    const index = [...safe, ...heldByGate];
    const dc = buildDecisionContext(index);
    for (const m of heldByGate) {
      assert.notEqual(safeNoiseCategory(m), null, `${m.id} is a category candidate`);
      assert.notEqual(decideSafeNoise(m, dc).confidence, "high", `${m.id} is held by the engine`);
    }
    assert.equal(eligibleSafeNoise(index, dc).length, safe.length);
  });

  it("the plan's safeToTidy equals the job snapshot size — one predicate, two callers", () => {
    const index = [...safe, ...heldByGate, ...notCandidates];
    const dc = buildDecisionContext(index);
    const plan = buildTidyPlan(index, dc);
    assert.equal(plan.safeToTidy, eligibleSafeNoise(index, dc).length);
    assert.equal(plan.categories.reduce((a, c) => a + c.count, 0), plan.safeToTidy);
    assert.deepEqual(plan.categories.map((c) => c.key), ["promotions", "newsletters"]);
    // Brief page "Review cleanup": the breakdown by sender adds up to the same number, with real subjects.
    assert.equal((plan.batch ?? []).reduce((a, b) => a + b.count, 0), plan.safeToTidy);
    assert.ok((plan.batch ?? []).every((b) => b.subjects.length >= 1 && b.subjects.length <= 2));
  });

  it("preview never widens the gate: a message the engine holds cannot be counted even when its category says noise", () => {
    const dc = buildDecisionContext(heldByGate);
    assert.equal(eligibleSafeNoise(heldByGate, dc).length, 0);
  });

  it("the clean-up summary names what stays protected, by consequence — and consequential mail never counts as ready", () => {
    const consequential = [
      row({ id: "c-renew", fromEmail: "billing@lingotrail.example", fromName: "Lingotrail", subject: "Your subscription renews in 3 days · €219", hasListUnsubscribe: false, isFromNoReply: true, category: "commercial" }),
      row({ id: "c-trial", fromEmail: "team@saas.example", fromName: "SaaS", subject: "Your trial ends tomorrow", hasListUnsubscribe: false, category: "notification" }),
      row({ id: "c-price", fromEmail: "hello@energy.example", fromName: "Energy Co", subject: "Changes to your electricity price from October", hasListUnsubscribe: true, category: "newsletter" }),
      row({ id: "c-pay", fromEmail: "accounts@vendor.example", fromName: "Vendor", subject: "Payment due by Friday", hasListUnsubscribe: false, category: "notification" }),
      row({ id: "c-receipt", fromEmail: "receipts@shop.example", fromName: "Shop", subject: "Your receipt #88213", hasListUnsubscribe: false, category: "notification" }),
      row({ id: "c-otp", fromEmail: "no-reply@accounts.example", fromName: "", subject: "Your security code", hasListUnsubscribe: false, isFromNoReply: true, category: "notification" }),
    ];
    const index = [...safe, ...heldByGate, ...consequential];
    const sum = summarizeCleanup(index, buildDecisionContext(index));
    assert.deepEqual(sum.eligible.map((e) => e.m.id).sort(), ["s1", "s2", "s3"]);
    assert.ok(sum.protectedCounts.renewals >= 4, `renewal/trial/price/payment are protected as renewals: ${sum.protectedCounts.renewals}`);
    assert.ok(sum.protectedCounts.records >= 2, "receipts/orders are protected as records");
    assert.ok(sum.protectedCounts.security >= 2, "codes are protected as security");
    assert.ok(sum.protectedCounts.travel >= 1 && sum.protectedCounts.financial >= 1);
    const protectedTotal = Object.values(sum.protectedCounts).reduce((a, b) => a + b, 0);
    assert.equal(protectedTotal + sum.eligible.length + sum.uncertain, index.length, "every inbox message is ready, protected or uncertain — nothing vanishes");
  });
});

/* ── Gmail labels on index rows (0020, 2026-10-08) ─────────────────────────── */
describe("tidy eligibility with persisted Gmail labels", () => {
  // A plain marketing message from a brand mailbox with no List-Unsubscribe header: the only thing that says
  // "bulk" is Gmail's own Promotions category — exactly what pre-0020 index rows lacked.
  const plain = (id: string, labelIds: string[], extra: Partial<IndexedMessage> = {}) =>
    row({ id, fromEmail: "offers@brandhouse.example", fromName: "Brandhouse", subject: "Our autumn collection has landed", hasListUnsubscribe: false, labelIds, receivedAt: daysAgo(20), ...extra });

  it("the Promotions label makes an otherwise-unclear marketing message eligible", () => {
    const without = plain("p-nolabel", []), withLabel = plain("p-label", ["CATEGORY_PROMOTIONS"]);
    const index = [without, withLabel, ...safe];
    const dc = buildDecisionContext(index);
    assert.notEqual(decideSafeNoise(without, dc).confidence, "high", "without the label the engine is not sure");
    assert.equal(decideSafeNoise(withLabel, dc).confidence, "high", "with Gmail's Promotions category it is clear marketing");
    assert.ok(eligibleSafeNoise(index, dc).some((e) => e.m.id === "p-label"));
    assert.ok(!eligibleSafeNoise(index, dc).some((e) => e.m.id === "p-nolabel"));
  });

  it("finance, travel and security mail stays held even when Gmail files it under Promotions", () => {
    const labelled = [
      row({ id: "l-fin", fromEmail: "news@revolut.com", fromName: "Revolut", subject: "Your credit card statement is ready", labelIds: ["CATEGORY_PROMOTIONS"] }),
      row({ id: "l-travel", fromEmail: "offers@ryanair.com", fromName: "Ryanair", subject: "Your flight itinerary for Friday", labelIds: ["CATEGORY_PROMOTIONS"] }),
      row({ id: "l-sec", fromEmail: "no-reply@accounts.example", fromName: "", subject: "Your verification code", labelIds: ["CATEGORY_PROMOTIONS"], isFromNoReply: true, hasListUnsubscribe: false }),
      row({ id: "l-record", fromEmail: "shop@retail.example", fromName: "Retail", subject: "Your order confirmation #12345", labelIds: ["CATEGORY_PROMOTIONS"], hasListUnsubscribe: false }),
      row({ id: "l-action", fromEmail: "billing@saas.example", fromName: "SaaS", subject: "Action required: update your payment method", labelIds: ["CATEGORY_PROMOTIONS"] }),
    ];
    const dc = buildDecisionContext([...labelled, ...safe]);
    for (const m of labelled) assert.notEqual(decideSafeNoise(m, dc).confidence, "high", `${m.id} is held regardless of the label`);
    assert.equal(eligibleSafeNoise(labelled, dc).length, 0);
  });

  it("conflicting evidence holds: Promotions plus STARRED, or a thread you have written in, is never HIGH (IMPORTANT alone is a soft signal on clear bulk marketing, by the existing policy)", () => {
    const starred = plain("c-star", ["CATEGORY_PROMOTIONS", "STARRED"]);
    const known = plain("c-known", ["CATEGORY_PROMOTIONS"], { threadId: "t-mine" });
    const index = [starred, known, row({ id: "me", fromEmail: "me@self.example", subject: "Re: hello", sentByMe: true, threadId: "t-mine", category: "sent", hasListUnsubscribe: false })];
    const dc = buildDecisionContext(index);
    for (const m of [starred, known]) {
      const d = decideSafeNoise(m, dc);
      assert.notEqual(d.confidence, "high", `${m.id}: ${d.summary}`);
    }
    assert.equal(eligibleSafeNoise(index, dc).length, 0);
  });

  it("a stale source holds: a row no longer in the inbox is never offered, whatever its labels say", () => {
    const gone = plain("s-gone", ["CATEGORY_PROMOTIONS"], { inInbox: false });
    const dc = buildDecisionContext([gone, ...safe]);
    assert.equal(eligibleSafeNoise([gone], dc).length, 0);
  });

  it("preview, job snapshot and the gate's decision are one predicate over the same rows", () => {
    const withLabel = plain("one-label", ["CATEGORY_PROMOTIONS"]);
    const index = [withLabel, ...safe, ...heldByGate];
    const dc = buildDecisionContext(index);
    const preview = buildTidyPlan(index, dc).safeToTidy;
    const snapshot = eligibleSafeNoise(index, dc).map((e) => e.m.id).sort();
    const gateWouldMove = index.filter((m) => m.inInbox && safeNoiseCategory(m) !== null && decideSafeNoise(m, dc).confidence === "high").map((m) => m.id).sort();
    assert.equal(preview, snapshot.length);
    assert.deepEqual(snapshot, gateWouldMove);
    assert.ok(snapshot.includes("one-label"));
  });
});


// Production audit 2026-10-31: Gmail filed payment failures under Promotions and the clean-up would have archived them.
describe("tidy never archives payment-failure or account/security notices, whatever the Gmail category", () => {
  const promoFiled = (id: string, subject: string) => row({ id, fromEmail: "hello@mail.streamly.example", fromName: "Streamly", subject, labelIds: ["CATEGORY_PROMOTIONS"], receivedAt: daysAgo(30) });
  const risky = [
    promoFiled("p-renewal", "We couldn’t process your renewal payment"),
    promoFiled("p-update", "Reminder: payment update needed"),
    promoFiled("p-declined", "Your card was declined"),
    promoFiled("p-suspend", "Your account will be suspended in 3 days"),
    promoFiled("p-breach", "Security incident: your data may have been compromised"),
  ];
  it("none of them is eligible, and each is held as actionable", () => {
    const index = [...safe, ...risky];
    const dc = buildDecisionContext(index);
    const eligible = new Set(eligibleSafeNoise(index, dc, NOW).map((e) => e.m.id));
    for (const m of risky) {
      assert.equal(eligible.has(m.id), false, m.subject);
      assert.notEqual(decideSafeNoise(m, dc).confidence, "high", m.subject);
    }
    for (const m of safe) assert.equal(eligible.has(m.id), true, `plain promotions still tidy: ${m.subject}`);
  });
});

// Release 2026-10-31 (pilot review): without a List-Unsubscribe header, non-marketing mail is an account notice and a
// real address in Primary is personal outreach; neither may be tidied. Marketing without the header still tidies.
describe("tidy never archives account notices or personal outreach that lack an unsubscribe header", () => {
  const noHeader = (id: string, p: Partial<IndexedMessage> & { fromEmail: string; subject: string }) => row({ ...p, id, hasListUnsubscribe: false, receivedAt: daysAgo(40) });
  const blocked = [
    noHeader("a-trial", { fromEmail: "no-reply@email.codehub.example", fromName: "CodeHub", subject: "Welcome to your CodeHub Pilot free trial!", isFromNoReply: true, labelIds: ["CATEGORY_PROMOTIONS"] }),
    noHeader("a-settings", { fromEmail: "donotreply@hosting.example", fromName: "Hosting", subject: "Account Alert: Your settings were updated.", isFromNoReply: true, labelIds: ["CATEGORY_UPDATES"], category: "notification" }),
    noHeader("a-recruiter", { fromEmail: "sales@talentfirm.example", fromName: "Talent Firm", subject: "Urgently seeking a Wireless Engineer in Madrid!", labelIds: ["CATEGORY_PERSONAL"], category: "human" }),
  ];
  const stillTidy = noHeader("a-promo", { fromEmail: "kart@karting.example", fromName: "Karting", subject: "Give Dad the Gift of Speed — 20% off", labelIds: ["CATEGORY_PROMOTIONS"] });
  it("holds them for Review; a plain promotion without the header still tidies", () => {
    const index = [...safe, ...blocked, stillTidy];
    const dc = buildDecisionContext(index);
    const eligible = new Set(eligibleSafeNoise(index, dc, NOW).map((e) => e.m.id));
    for (const m of blocked) {
      assert.equal(eligible.has(m.id), false, m.subject);
      assert.notEqual(decideSafeNoise(m, dc).confidence, "high", m.subject);
    }
    assert.equal(eligible.has(stillTidy.id), true, "marketing without the header is unchanged");
  });
});

/* td76 — purpose over sector: who sends it no longer decides alone; what the message is for does. */
describe("td76 purpose over sector", () => {
  const rec = (p: Partial<IndexedMessage> & { id: string; fromEmail: string; subject: string }) => row({ hasListUnsubscribe: false, isFromNoReply: true, category: "notification", labelIds: ["CATEGORY_UPDATES"], receivedAt: daysAgo(60), ...p });

  it("genuine marketing from a bank or airline (unsubscribe + Promotions, no relationship) is eligible noise", () => {
    const fin = row({ id: "m-fin", fromEmail: "news@revolut.com", fromName: "Revolut", subject: "A new deal on premium", labelIds: ["CATEGORY_PROMOTIONS"] });
    const air = row({ id: "m-air", fromEmail: "offers@ryanair.com", fromName: "Ryanair", subject: "Seat sale — fly for €19.99", labelIds: ["CATEGORY_PROMOTIONS"] });
    const dc = buildDecisionContext([fin, air, ...safe]);
    assert.equal(decideSafeNoise(fin, dc).confidence, "high");
    assert.equal(decideSafeNoise(air, dc).confidence, "high");
  });

  it("a completed payment from a finance sender is a Reference record; a bill without payment evidence stays protected", () => {
    const paid = rec({ id: "f-paid", fromEmail: "no-reply@revolut.com", subject: "Pay Later repayment made ✅" });
    const bill = rec({ id: "f-bill", fromEmail: "microsoft-noreply@microsoft.com", subject: "Your Microsoft invoice G1234567 is ready" });
    const dc = buildDecisionContext([paid, bill], {});
    assert.equal(decideForLane(paid, dc, "reference").confidence, "high");
    const d = decideForLane(bill, dc, "reference");
    assert.equal(d.confidence, "protected");
    assert.equal(d.protectedFamily, "unsettled_invoice");
  });

  it("a sender with a recent payment problem: its orders are held, its receipts and sent payments are still records", () => {
    const failed = rec({ id: "b-fail", fromEmail: "billing@vendor.example", subject: "Your credit card was declined—update your payment information", receivedAt: daysAgo(30) });
    const order = rec({ id: "b-order", fromEmail: "billing@vendor.example", subject: "Your Vendor order on 01 December" });
    const receipt = rec({ id: "b-rcpt", fromEmail: "billing@vendor.example", subject: "Your receipt #2041-1188" });
    const dc = buildDecisionContext([failed, order, receipt]);
    assert.equal(decideForLane(order, dc, "reference").protectedFamily, "open_billing_issue");
    assert.equal(decideForLane(receipt, dc, "reference").confidence, "high");
    assert.notEqual(decideSafeNoise(failed, dc).confidence, "high");
  });

  it("a reply from a real address and a 'new message' notice are conversations, never noise", () => {
    const sv = row({ id: "c-sv", fromEmail: "info@flottsbro.example", subject: "Sv: Dear Team, do you offer prices for groups", isFromNoReply: true, hasListUnsubscribe: false, labelIds: ["CATEGORY_PERSONAL"] });
    const ping = row({ id: "c-ping", fromEmail: "tinder@mail.tinder.example", subject: "Someone sent you a new message 💌", labelIds: ["CATEGORY_PROMOTIONS"] });
    const dc = buildDecisionContext([sv, ping, ...safe]);
    assert.equal(decideSafeNoise(sv, dc).protectedFamily, "conversation");
    assert.equal(decideSafeNoise(ping, dc).protectedFamily, "conversation");
  });
});

/* td76 — a bulk sender profile alone never turns an account/service notice into noise (rc replay 2026-11-01). */
describe("td76 account notices from bulk senders", () => {
  it("password, activation, deletion, billing and terms notices go to Review; a plain promotion from the same sender still tidies", () => {
    const from = "contact@shop.example";
    const mk = (id: string, subject: string) => row({ id, fromEmail: from, fromName: "Shop", subject, labelIds: ["CATEGORY_UPDATES"], category: "notification" });
    const notices = ["Reset your account password", "Your Activation Code", "Reminder: Your account is scheduled for deletion in 10 days", "[Billing Update] usage tier and billing caps", "Important: We've updated our terms.", "SEPA Payments - Example Credit Union"].map((s, i) => mk(`n${i}`, s));
    const promo = mk("p", "Meet the new spring collection");
    const dc = buildDecisionContext([...notices, promo, ...Array.from({ length: 6 }, (_, i) => mk(`bulk${i}`, "Weekend sale — 20% off"))]);
    for (const n of notices) assert.notEqual(decideSafeNoise(n, dc).confidence, "high", n.subject);
    assert.equal(decideSafeNoise(promo, dc).confidence, "high");
  });
});

describe("td76 ticket purchases", () => {
  it("a recent ticket purchase stays (the event may be ahead); a season-old one files as Reference", () => {
    const mk = (id: string, days: number) => row({ id, fromEmail: "receipt@tickster.example", subject: "Information and receipt for your purchase to New Year's Eve gala", hasListUnsubscribe: false, isFromNoReply: true, category: "notification", labelIds: ["CATEGORY_UPDATES"], receivedAt: daysAgo(days) });
    const recent = mk("t-new", 40), old = mk("t-old", 300);
    const dc = buildDecisionContext([recent, old]);
    assert.equal(decideForLane(recent, dc, "reference").protectedFamily, "possible_upcoming_event");
    assert.equal(decideForLane(old, dc, "reference").confidence, "high");
  });
});

/* td76 independent-review fixes (2026-11-01): each case is a subject the review showed td76 could have archived. */
describe("td76 review fixes", () => {
  const upd = (p: Partial<IndexedMessage> & { id: string; fromEmail: string; subject: string }) => row({ category: "notification", labelIds: ["CATEGORY_UPDATES"], receivedAt: daysAgo(60), ...p });

  it("a keyword-free bank or clinic notice from a bulk-profiled sender stays protected; real bank marketing still tidies", () => {
    const bank = (id: string, subject: string) => upd({ id, fromEmail: "no-reply@revolut.com", fromName: "Revolut", subject });
    const notices = [bank("r1", "Unusual activity on your card"), bank("r2", "Your card has been frozen"), bank("r3", "Your new PIN"),
      upd({ id: "c1", fromEmail: "notifications@cliniko.com", fromName: "Clinic", subject: "Your results are ready to view" })];
    const promo = bank("r4", "30% off Premium for 3 months");
    const dc = buildDecisionContext([...notices, promo, ...Array.from({ length: 6 }, (_, i) => bank(`rb${i}`, "Weekend deal: 20% off"))]);
    for (const n of notices) assert.notEqual(decideSafeNoise(n, dc).confidence, "high", n.subject);
    assert.equal(decideSafeNoise(promo, dc).confidence, "high");
  });

  it("negated or future payment wording never settles a bill; 'thank you for your order' is not payment", () => {
    const rec = (id: string, subject: string, fromEmail = "billing@vendor.example") => upd({ id, fromEmail, subject, hasListUnsubscribe: false, isFromNoReply: true });
    const notYet = rec("i1", "Reminder: invoice 1043 not yet paid"), toBePaid = rec("i2", "Invoice INV-22: amount to be paid by 5 December"), paid = rec("i3", "Invoice 1043 has been paid");
    const dc = buildDecisionContext([notYet, toBePaid, paid]);
    assert.notEqual(decideForLane(notYet, dc, "reference").confidence, "high");
    assert.notEqual(decideForLane(toBePaid, dc, "reference").confidence, "high");
    assert.equal(decideForLane(paid, dc, "reference").confidence, "high");
    const hasnt = rec("i4", "Invoice 1043 hasn't been paid");
    assert.notEqual(decideForLane(hasnt, buildDecisionContext([hasnt]), "reference").confidence, "high");
  });

  it("billing keys group a company's subdomains, but never all Gmail users", async () => {
    const { billingKey } = await import("./semantics");
    assert.equal(billingKey("noreply@billing.vendor.com"), billingKey("orders@vendor.com"));
    assert.equal(billingKey("a@shop.vendor.co.uk"), "vendor.co.uk");
    assert.notEqual(billingKey("alice@outlook.com"), billingKey("bob@outlook.com"));
  });

  it("a payment problem holds the whole company's orders (any mailbox), and per account on Stripe", () => {
    const fail = upd({ id: "m-fail", fromEmail: "account-security-noreply@microsoft.com", subject: "Your credit card was declined—update your payment information", receivedAt: daysAgo(20) });
    const order = upd({ id: "m-order", fromEmail: "microsoft-noreply@microsoft.com", subject: "Your Microsoft order on 01 December", hasListUnsubscribe: false, isFromNoReply: true });
    const sFail = upd({ id: "s-fail", fromEmail: "failed-payments+acct_abc@stripe.com", subject: "€30 payment to Acme was unsuccessful", receivedAt: daysAgo(20) });
    const sOrder = upd({ id: "s-order", fromEmail: "receipts+acct_abc@stripe.com", subject: "Your order #123", hasListUnsubscribe: false, isFromNoReply: true });
    const other = upd({ id: "s-other", fromEmail: "receipts+acct_zzz@stripe.com", subject: "Your order #456", hasListUnsubscribe: false, isFromNoReply: true });
    const dc = buildDecisionContext([fail, order, sFail, sOrder, other]);
    assert.equal(decideForLane(order, dc, "reference").protectedFamily, "open_billing_issue");
    assert.equal(decideForLane(sOrder, dc, "reference").protectedFamily, "open_billing_issue");
    assert.notEqual(decideForLane(other, dc, "reference").protectedFamily, "open_billing_issue", "another Stripe merchant is unaffected");
  });
});

// Transactional guard (21 Nov 2026): every case below carries an unsubscribe header, and each was cleared as noise
// before the guard (found by running the engine over them). None may be tidy-eligible now; marketing still is.
describe("tidy never clears transactional mail, whatever its headers say", () => {
  const tx = [
    row({ id: "t-purchase", fromEmail: "receipts@cafeapp.example", fromName: "CafeApp", subject: "Your purchase from CafeApp", category: "newsletter" }),
    row({ id: "t-coach", fromEmail: "bookings@coachline.example", fromName: "Coachline", subject: "Your coach ticket", receivedAt: daysAgo(4), category: "signal_candidate" }),
    row({ id: "t-tickets", fromEmail: "tickets@arena.example", fromName: "Arena", subject: "Your tickets for The Band" }),
    row({ id: "t-voucher", fromEmail: "hello@wheels.example", fromName: "Wheels", subject: "Your car hire voucher - pick up 12 Dec" }),
    row({ id: "t-support", fromEmail: "support@saasdesk.example", fromName: "SaaS Desk", subject: "Ticket #4521 has been updated", category: "newsletter" }),
    row({ id: "t-delivery", fromEmail: "noreply@parcel.example", fromName: "Parcel", subject: "Your delivery is scheduled", isFromNoReply: true }),
    row({ id: "t-mailbox", fromEmail: "orders@gadgets.example", fromName: "Gadgets", subject: "Thanks for shopping with us" }),
    row({ id: "t-shipped", fromEmail: "news@shop.example", fromName: "Shop", subject: "Good news: it has been dispatched", category: "newsletter" }),
  ];
  const marketing = [
    row({ id: "m-sale", fromEmail: "news@brandstore.example", fromName: "Brand Store", subject: "Weekend sale — 20% off everything" }),
    row({ id: "m-digest", fromEmail: "digest@forum.example", fromName: "Forum", subject: "Your weekly digest", category: "newsletter" }),
    row({ id: "m-new", fromEmail: "hello@serumco.example", fromName: "Serum Co", subject: "Introducing our new arrivals", category: "newsletter" }),
  ];

  it("names the reason from the subject or the sender's mailbox, and leaves marketing alone", async () => {
    const { transactionalReason } = await import("./policy");
    for (const r of tx) assert.ok(transactionalReason(r.subject, r.fromEmail), `${r.id} should read as transactional`);
    for (const r of marketing) assert.equal(transactionalReason(r.subject, r.fromEmail), null, `${r.id} is marketing`);
    assert.equal(transactionalReason("Receipts and recipes for the weekend", "news@food.example"), null, "a word inside another phrase is not enough: 'receipts' needs to be the thing itself");
  });

  it("none of them is eligible for the clean-up; they are counted under 'Left alone' as records", () => {
    const rows = [...tx, ...marketing], ctx = buildDecisionContext(rows);
    const ok = eligibleSafeNoise(rows, ctx).map((e) => e.m.id).sort();
    assert.deepEqual(ok, marketing.map((r) => r.id).sort(), "only the marketing rows may move");
    for (const r of tx) {
      const d = decideSafeNoise(r, ctx);
      assert.notEqual(d.confidence, "high", `${r.id} must not be cleared`);
    }
    const sum = summarizeCleanup(rows, ctx);
    assert.equal(sum.eligible.length, marketing.length);
    assert.ok(sum.protectedCounts.records >= tx.length - 2, "transactional mail shows as kept records (some are held earlier by an older rule)");
  });

  it("a learned 'safe noise' rule on a sender does not file that sender's receipts or orders, and still clears its routine mail", async () => {
    const { mapPolicy } = await import("./policy");
    const rule = { ruleId: "r1", verdict: "safe_noise", reason: "always noise", target: { kind: "domain", value: "mealbox.example" }, origin: "user_confirmation", source: "test" } as never;
    const msg = (subject: string) => ({ id: "x", threadId: "t", fromName: "MealBox", fromEmail: "hello@mealbox.example", subject, receivedAt: daysAgo(10), inInbox: true, unread: false, sentByMe: false, hasListUnsubscribe: true, isFromNoReply: false, labelIds: [] });
    const view = (intent: string) => ({ senderType: "bulk", sector: "general", intent, relationship: "none", lifecycle: "stale", risk: "normal", ageDays: 10, evidence: [] }) as never;
    // The engine read these two as a record: before the guard the rule returned "high" ahead of the record check.
    for (const subject of ["Your MealBox receipt", "Your order confirmation #5512"]) {
      const d = mapPolicy(msg(subject), view("transaction_record"), "safe_noise", { senderCount: 40 }, rule);
      assert.notEqual(d.confidence, "high", `${subject}: ${d.summary}`);
    }
    // Even if the reading called it marketing, the wording alone keeps it.
    assert.notEqual(mapPolicy(msg("Your purchase from MealBox"), view("marketing"), "safe_noise", { senderCount: 40 }, rule).confidence, "high");
    // The rule itself still works for the sender's routine mail.
    assert.equal(mapPolicy(msg("New recipes this week"), view("marketing"), "safe_noise", { senderCount: 40 }, rule).confidence, "high");
    // And filing a receipt as a record (the reference lane) is not blocked by the guard.
    const ref = mapPolicy(msg("Your MealBox receipt"), view("transaction_record"), "reference", { senderCount: 40 });
    assert.ok(!ref.signals.some((x) => x.name === "transactional"), "the guard only refuses the noise lane");
  });
});
