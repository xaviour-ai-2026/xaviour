/**
 * Phase 3A attention work: identity, consequential automated notices, repetitive-event grouping, attention levels.
 * The automated subjects are sanitized versions of the patterns seen in the frozen Gmail baseline (names, numbers
 * and domains replaced). Synthetic data only.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyAutomated, isAutomatedAddress, machineKey, senderOrg } from "../src/consequence.ts";
import { verifiedFromSelf } from "../src/trust.ts";
import { attentionOf, isConfirmationOnly, isTimeBoundCode } from "../src/attention.ts";
import { decide } from "../src/decisionApi.ts";
import { canvas, situationView } from "../src/projection.ts";
import type { ExtractOutput } from "../src/stubModel.ts";
import { arrive, build, MARTA, OBJECTS, SELF, SESSION } from "./fixture.ts";

const silent = (): ExtractOutput => ({ asks: [], commitments: [], facts: [], answers: [], partyClaims: [] });
let n = 0;
const msg = (author: string, title: string, at: string, extra: Record<string, unknown> = {}) =>
  ({ ...OBJECTS.m1!, objectId: `x${++n}`, containerId: `thx${n}`, author, participants: [author, SELF], title, body: "Body not used for automated mail. Reference ZXCANARY200.", occurredAt: at, ...extra });
const sitOf = (sys: ReturnType<typeof build>, objectId: string) => sys.store.get(sys.correlator.situationOf(sys.log.byObject(objectId)!.id)!);
const bot = (sys: ReturnType<typeof build>, address: string) => { sys.graph.add(address, "org", [address], "automated", "deterministic"); return address; };
const T = (h: number, m = 0) => `2026-10-01T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00.000Z`;

test("A1 identity: every confirmed address of the user is the same self party; look-alikes stay external", () => {
  const sys = build();
  const self = sys.graph.selfId();
  const id = (a: string) => sys.graph.resolve(a).id;
  assert.equal(id(SELF), self, "primary account address");
  assert.equal(id(SELF.toUpperCase()), self, "case variant");
  assert.equal(id(` ${SELF} `), self, "surrounding whitespace");
  assert.equal(sys.graph.addIdentity(self, "sam.rivera@syncorp-other.example", "user_confirmed"), "added");
  assert.equal(id("Sam.Rivera@Syncorp-Other.example"), self, "confirmed secondary address, any case");
  // Aliases count only when confirmed, each one explicitly. A "+tag" form is NOT inferred: a From header is not
  // authenticated, and a contact form or a stranger can write one.
  assert.notEqual(id("sam+billing@syncorp.example"), self, "an unconfirmed sub-address is not the user");
  assert.equal(sys.graph.addIdentity(self, "sam+billing@syncorp.example", "user_confirmed"), "refused", "already seen as someone else: effective on the next rebuild");
  const fresh = build();
  assert.equal(fresh.graph.addIdentity(fresh.graph.selfId(), "sam+press@syncorp.example", "user_confirmed"), "added");
  assert.equal(fresh.graph.resolve("Sam+Press@syncorp.example").id, fresh.graph.selfId(), "a confirmed alias, any case");
  assert.notEqual(fresh.graph.resolve("sam+other@syncorp.example").id, fresh.graph.selfId());
  // Not inferred: a model's or default claim, another local part, another domain, a look-alike domain.
  assert.equal(sys.graph.addIdentity(self, "sam@elsewhere.example", "model"), "refused");
  assert.equal(sys.graph.addIdentity(self, "sam@elsewhere.example", "default"), "refused");
  assert.equal(sys.graph.addIdentity(self, "not an address", "user_confirmed"), "refused");
  for (const other of ["sam.rivera@syncorp.example", "samr@syncorp.example", "sam@syncorp.example.evil.example", "sam@syncorp-example.co", "sam@syncorpp.example", "sam+x@elsewhere.example", "5am@syncorp.example"]) {
    assert.notEqual(id(other), self, other);
    assert.equal(sys.graph.classOf(id(other)), "unknown_external", other);
  }
  // An address already seen as someone else is never re-pointed silently.
  assert.equal(sys.graph.addIdentity(self, MARTA, "user_confirmed"), "refused");
  assert.equal(sys.graph.addIdentity(self, "samr@syncorp.example", "user_confirmed"), "refused", "already a party: takes effect on the next rebuild, not by rewriting");
});

test("A2 identity: mail carrying the user's address is theirs only when the mailbox's own Sent mail vouches for it", () => {
  const ALT = "sam.rivera@syncorp-other.example";
  const outreach = (sys: ReturnType<typeof build>) => {
    // The connector reports it as received: the address is not the connected account's and it is not in Sent.
    sys.provider.put({ ...OBJECTS.m1!, objectId: "o1", containerId: "th-o1", author: ALT, participants: [ALT, "editor@dailypost.example"], title: "A new app for drivers", occurredAt: T(8),
      body: "Hello, could we meet for a fifteen minute demo next week? Reference ZXCANARY201." });
    sys.model.extract = () => ({ ...silent(), asks: [{ topics: [], what: "Meet for a demo", dueStated: false }] });
    return sys;
  };
  // Confirmed address (Phase 3G): the user's own outreach in outbound shape (they are not among the recipients). Its ask
  // is theirs, directed at the editor: waiting on the editor. It settles nothing and discloses nothing (see trust.ts).
  const unproven = build();
  assert.equal(unproven.graph.addIdentity(unproven.graph.selfId(), ALT, "user_confirmed"), "added");
  outreach(unproven);
  arrive(unproven, []);
  assert.equal(unproven.graph.resolve(ALT).id, unproven.graph.selfId(), "one self party for both addresses");
  assert.deepEqual([sitOf(unproven, "o1").state, attentionOf(unproven, sitOf(unproven, "o1")), canvas(unproven, SESSION).status], ["watching", "watching", "CLEAR"]);
  // Proven (Sent mail of the connected mailbox): the user's own outreach. They are waiting on the editor.
  const proven = build();
  proven.model.extract = () => ({ ...silent(), asks: [{ topics: [], what: "Meet for a demo", dueStated: false }] });
  arrive(proven, [{ ...OBJECTS.m1!, objectId: "o1", containerId: "th-o1", author: SELF, participants: [SELF, "editor@dailypost.example"], title: "A new app for drivers", occurredAt: T(8), body: "Hello, could we meet for a fifteen minute demo next week? Reference ZXCANARY201." }]);
  const sit = sitOf(proven, "o1");
  assert.deepEqual([sit.state, sit.kind, attentionOf(proven, sit), canvas(proven, SESSION).status], ["watching", "waiting_on_other", "watching", "CLEAR"]);
  assert.equal(situationView(proven, SESSION, sit.id)!.possibleAsks.length, 0, "the guard does not fire on the user's own words");
  // A reply that merely carries one of the user's addresses settles nothing; their Sent mail does.
  const reply = (from: string, sent: boolean) => {
    const c = build(); c.graph.addIdentity(c.graph.selfId(), ALT, "user_confirmed"); c.model.extract = silent;
    arrive(c, [{ ...OBJECTS.m1!, objectId: "q1", author: MARTA, participants: [MARTA, SELF], title: "Budget", body: "Sam, could you approve the budget before Friday? Reference ZXCANARY202.", occurredAt: T(8) }]);
    c.log.ingest({ tenantId: SESSION.tenantId, userId: SESSION.userId, source: "gmail", type: sent ? "message.sent" : "message.received", providerRef: { connector: "gmail", accountId: OBJECTS.m1!.accountId, objectId: "q2", containerId: OBJECTS.m1!.containerId, revision: "r" },
      occurredAt: T(9), meta: { author: from, participants: [from, MARTA], title: "Re: Budget", tokens: [], links: [], attachmentNames: [], descriptor: { senderAuth: "dmarc_pass" } } });
    c.provider.put({ ...OBJECTS.m1!, objectId: "q2", author: from, participants: [from, MARTA], title: "Re: Budget", body: "Approved. Reference ZXCANARY203.", occurredAt: T(9) });
    c.provider.toEvent("q2");
    arrive(c, []);
    return canvas(c, SESSION).status;
  };
  assert.equal(reply(SELF, true), "CLEAR", "the mailbox's own Sent mail");
  assert.equal(reply(ALT, false), "NEEDS_YOU", "the second address, unproven");
  assert.equal(reply(SELF.toUpperCase(), false), "NEEDS_YOU", "the primary address in From, not in Sent");
});

test("A3 consequential automated notices are recognised from the subject alone; routine mail is not; weak cues are uncertain", () => {
  const fam = (s: string, promo = false) => { const v = classifyAutomated(s, { promo, bulk: promo }); return [v.cls, ...v.families]; };
  const C = "AUTOMATED_CONSEQUENTIAL", L = "AUTOMATED_LOW_VALUE", U = "AUTOMATED_UNCERTAIN";
  // Sanitized baseline patterns.
  assert.deepEqual(fam("Acme Workspace: Payment was declined for example.org"), [C, "payment_failure"]);
  assert.deepEqual(fam("Payment failure: Acme Workspace Business for example.org"), [C, "payment_failure"]);
  assert.deepEqual(fam("Action required: your billing account 0A1B2C-3D4E5F is past due"), [C, "account_past_due", "action_required"]);
  assert.deepEqual(fam("Your Project: Example App is at risk of suspension"), [C, "suspension_risk"]);
  assert.deepEqual(fam("[Action Required] Cloud database minor versions deprecating on 1 March"), [C, "action_required", "deprecation"]);
  assert.deepEqual(fam("[Action Advised] Test build configurations before new default version"), [C, "action_advised"]);
  assert.deepEqual(fam("[Notification] Upcoming routine retirement of your container hosts"), [C, "deprecation"]);
  assert.deepEqual(fam("[Trust Center] 1 high security violation found"), [C, "security_violation"]);
  assert.deepEqual(fam("[Notice] Possible unresolved security risks in your Admin Console"), [C, "security_violation"]);
  assert.deepEqual(fam("Cloud Budgets: Account 000000000000 has a budget exceeding your alert threshold"), [C, "budget_threshold"]);
  assert.deepEqual(fam("[Case 100000000000001] New correspondence added"), [C, "support_case_reply"]);
  assert.deepEqual(fam("RE:[CASE 100000000000001] Quota Increase: Model service"), [C, "support_case_reply"]);
  assert.deepEqual(fam("New reply on your support request #1585"), [C, "support_case_reply"]);
  assert.deepEqual(fam("Password reset requested"), [C, "auth_security"]);
  assert.deepEqual(fam("New login to Tracker"), [C, "auth_security"]);
  assert.deepEqual(fam("Your flight to Lisbon has been cancelled"), [C, "booking_change"]);
  assert.deepEqual(fam("Your appointment was rescheduled"), [C, "booking_change"]);
  assert.deepEqual(fam("Your domain example.org is expiring in 3 days"), [C, "suspension_risk"]);
  // Good news settles; it does not raise.
  const paid = classifyAutomated("Acme Workspace: We've received your payment for example.org");
  assert.deepEqual([paid.cls, paid.resolves.includes("payment_failure")], [L, true]);
  // Routine and transient.
  for (const s of ["Your Example sign-in code", "Your sign-in link for Example", "Verify your identity", "Welcome to the Builder community", "You've joined Zero to Shipped",
    "Registration approved for Builder Day", "Tax Invoice Available", "Subscription has been renewed", "ExampleApp 2.1.0 (20260101.1) for iOS is now available to test.",
    "Here's your September newsletter", "Weekly #37: Insights from what developers run", "Your communication preferences have been updated", "Updates to our Payment Processing Terms"]) assert.deepEqual(fam(s), [L], s);
  // A case the user opened is an unresolved state (attention boundary): something to know, no longer routine mail.
  assert.deepEqual(fam("Cloud Support: You have opened a new Support case: 100000000000001"), [C, "support_case_opened"]);
  // Marketing mail keeps only the high-severity families: an offer that "expires" is not a suspension risk, a real payment failure still is.
  assert.deepEqual(fam("Last chance: your booking discount has been changed", true), [L]);
  assert.deepEqual(fam("Payment declined for your subscription", true), [C, "payment_failure"]);
  // Weak cues: undecided from the subject. Only these may reach a model.
  for (const s of ["Review of your ExampleApp (iOS) submission is complete.", "Important information about your account", "New message in Builder Day chat"]) assert.deepEqual(fam(s), [U], s);
  // Machine senders, including the underscore form the application's list misses.
  for (const a of ["testflight_no_reply@email.vendor.example", "no_reply@email.vendor.example", "no-reply@x.example", "alerts@x.example", "notifications@x.example", "mailer-daemon@x.example"]) assert.ok(isAutomatedAddress(a), a);
  // Role addresses a person may write from are NOT machines by their local part: their mail is read, not judged by subject.
  for (const a of ["marta@caldera-bank.example", "sam@syncorp.example", "reply.to.sam@x.example", "support@x.example", "info@x.example", "hello@x.example", "billing@x.example", "team@x.example", "ana.bot@x.example"]) assert.ok(!isAutomatedAddress(a), a);
  // An automated subject no rule recognises is undecided, not quiet, unless the pre-filter saw bulk mail.
  assert.deepEqual(fam("Contract for signature"), [U]);
  assert.equal(classifyAutomated("Contract for signature", { bulk: true }).cls, L);
  assert.deepEqual(fam("Your weekly backup failed"), [U], "trouble words outrank routine words");
  // Fifth-review misses, now caught.
  for (const s2 of ["Your payment method was declined", "We couldn’t process your payment", "Your payment could not be processed", "Account suspended", "Your password has been changed", "Renewal failed", "Your card has expired", "Your itinerary has changed", "Dispute opened for your payment", "Your trial ends tomorrow", "Unable to renew your domain"]) assert.equal(classifyAutomated(s2).cls, C, s2);
  // Good news is only good news: a condition or a negation is not, and "no action required" raises nothing.
  assert.equal(classifyAutomated("Your account will be suspended unless payment has been received by Friday").cls, C);
  assert.deepEqual(classifyAutomated("Unless payment has been received your invoice stays open").resolves, []);
  assert.notEqual(classifyAutomated("No action required: maintenance completed").cls, C);
  assert.deepEqual(classifyAutomated("Your case 12345 has been closed").resolves, ["support_case_reply", "support_case_opened"]);
  assert.deepEqual(classifyAutomated("Partial payment received for Acme Workspace, balance still due for example.org").resolves, [], "a part payment is not a settlement");
});

test("A4 a consequential notice is never quiet: only the user closes it; later good news is a hint to confirm, not a settlement", () => {
  const sys = build();
  const cloud = bot(sys, "billing-noreply@mail.acme-cloud.example");
  arrive(sys, [msg(cloud, "Acme Workspace: Payment was declined for example.org", T(8))]);
  const sit = sitOf(sys, `x${n}`);
  assert.deepEqual([sit.state, sit.stateCause, sit.kind, attentionOf(sys, sit)], ["needs_user", "CONSEQUENTIAL_NOTICE", "notice", "needs_you"]);
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU");
  assert.equal(sys.model.calls, 0, "no model and no body read for a deterministic notice");
  assert.equal(sys.provider.calls.bodyReads, 0);
  assert.deepEqual(situationView(sys, SESSION, sit.id)!.notices.map((x) => [x.families, x.severity, x.basis, x.status]), [[["payment_failure"], "high", "deterministic", "open"]]);
  // A repeat for the same account joins the same Situation: one surface, not two.
  arrive(sys, [msg(cloud, "Payment failure: Acme Workspace Business for example.org", T(9))]);
  assert.equal(sys.store.all(SESSION).filter((s) => s.state === "needs_user").length, 1);
  assert.equal(canvas(sys, SESSION).needsYou, 1);
  // Good news for the same account from the same sender (Phase 3G lifecycle): the sender's own later word about the
  // same keyed thing supersedes the decline. No body was read on either side, so the two headers decide: handled.
  arrive(sys, [msg(cloud, "Acme Workspace: We've received your payment for example.org", T(10))]);
  const settled = sys.store.get(sit.id);
  assert.deepEqual([attentionOf(sys, settled), canvas(sys, SESSION).status], ["quiet", "CLEAR"]);
  assert.deepEqual(situationView(sys, SESSION, sit.id)!.notices.map((x) => [x.status, x.demand]), [["superseded", "none"], ["superseded", "none"], ["info", "none"]]);
  // A new failure afterwards re-raises it: the earlier settlement is now conflicted and the new decline is open: needs the user.
  arrive(sys, [msg(cloud, "Acme Workspace: Payment was declined for example.org", T(11))]);
  assert.deepEqual([sys.store.get(sit.id).stateCause, canvas(sys, SESSION).status], ["CONSEQUENTIAL_NOTICE", "NEEDS_YOU"]);
  // confirm_resolved on the notice item works too, item by item.
  for (const o of situationView(sys, SESSION, sit.id)!.notices.filter((x) => x.status === "open" || x.status === "conflicted")) assert.ok(decide(sys, SESSION, { kind: "confirm_resolved", situationId: sit.id, itemId: o.id }).ok);
  assert.deepEqual([sys.store.get(sit.id).stateCause, canvas(sys, SESSION).status], ["NOTICE_SETTLED", "CLEAR"]);
});

test("A5 an uncertain automated notice is not understood until judged; a low-value one is quiet; neither is sent to the extraction model", () => {
  const sys = build();
  const store = bot(sys, "no_reply@email.appstore.example");
  arrive(sys, [msg(store, "Review of your ExampleApp (iOS) submission is complete.", T(8))]);
  const id = `x${n}`;
  const sit = sitOf(sys, id);
  assert.deepEqual([sit.state, sit.stateCause, attentionOf(sys, sit)], ["needs_user", "NOT_FULLY_UNDERSTOOD", "not_fully_understood"]);
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU", "undecided is never CLEAR");
  assert.equal(sys.model.calls, 0);
  // A verdict arrives (a model asked about the subject, outside the turn): consequential keeps it, low value quiets it.
  sys.adjudications.set(sys.log.byObject(id)!.id, "consequential");
  arrive(sys, []);
  const { runTurn } = await_import();
  runTurn(sys, sit.id, "timer:retry");
  // A model's "consequential" on a subject no family matched carries no stated demand: something to know, never CLEAR.
  assert.deepEqual([sys.store.get(sit.id).stateCause, situationView(sys, SESSION, sit.id)!.notices[0]!.basis, attentionOf(sys, sys.store.get(sit.id)), canvas(sys, SESSION).status], ["NOTICE_MUST_KNOW", "model", "must_know", "MUST_KNOW"]);
  const b = build();
  const s2 = bot(b, "no_reply@email.appstore.example");
  arrive(b, [msg(s2, "Review of your ExampleApp (iOS) submission is complete.", T(8))]);
  const bid = `x${n}`;
  b.adjudications.set(b.log.byObject(bid)!.id, "low_value");
  runTurn(b, sitOf(b, bid).id, "timer:retry");
  assert.deepEqual([sitOf(b, bid).state, attentionOf(b, sitOf(b, bid)), canvas(b, SESSION).status], ["watching", "quiet", "CLEAR"]);
  // Low value: quiet, no model, no body.
  const c = build();
  const news = bot(c, "newsletter@updates.vendor.example");
  arrive(c, [msg(news, "Here's your September newsletter", T(8), { })]);
  assert.deepEqual([attentionOf(c, sitOf(c, `x${n}`)), canvas(c, SESSION).status, c.model.calls, c.provider.calls.bodyReads], ["quiet", "CLEAR", 0, 0]);
});

test("A6 repetitive machine events form one Situation by a deterministic key; different things and human mail never do", () => {
  const key = machineKey;
  const TF = "testflight_no_reply@email.vendor.example";
  // Version/build lineage: the same template with different numbers.
  assert.equal(key(TF, "ExampleApp 2.1.0 (20260101.1) for iOS is now available to test."), key(TF, "ExampleApp 2.1.2 (20260105) for iOS is now available to test."));
  assert.notEqual(key(TF, "ExampleApp 2.1.0 (1) for iOS is now available to test."), key(TF, "OtherApp 2.1.0 (1) for iOS is now available to test."), "another app");
  assert.notEqual(key(TF, "ExampleApp 2.1.0 (1) for iOS is now available to test."), key("no_reply@other-vendor.example", "ExampleApp 2.1.0 (1) for iOS is now available to test."), "another sender");
  // Stable reference: every message on one case, whatever its wording; another case is another Situation.
  const AWS = "no-reply@cloud.example";
  assert.equal(key(AWS, "[Case 100000000000001] New correspondence added"), key(AWS, "RE:[CASE 100000000000001] Quota Increase: Model service"));
  assert.equal(key(AWS, "Cloud Support: You have opened a new Support case: 100000000000001"), key(AWS, "[Case 100000000000001] New correspondence added"));
  assert.notEqual(key(AWS, "[Case 100000000000001] New correspondence added"), key(AWS, "[Case 100000000000002] New correspondence added"));
  // Billing state of one account.
  assert.equal(key("a@acme.example", "Acme: Payment was declined for example.org"), key("b@mail.acme.example", "Acme: Your invoice is available for example.org"));
  assert.notEqual(key("a@acme.example", "Acme: Payment was declined for example.org"), key("a@acme.example", "Acme: Payment was declined for other.org"));
  // Too short or generic to be a key; and mail infrastructure prefixes do not split one sender.
  assert.equal(key(AWS, "Update"), null);
  assert.equal(key(AWS, "Hello there"), null);
  assert.equal(senderOrg("x@email.vendor.example"), senderOrg("y@vendor.example"));

  const sys = build(); bot(sys, TF);
  const builds = ["2.1.0 (20260926.1)", "2.1.0 (20260926.2)", "2.1.1 (20260928)", "2.1.1 (20260929)", "2.1.1 (20260930.1)", "2.1.2 (20261001)", "2.1.2 (20261002)"];
  arrive(sys, builds.map((b, i) => msg(TF, `ExampleApp ${b} for iOS is now available to test.`, T(8, i))));
  const sits = sys.store.all(SESSION);
  assert.equal(sits.length, 1, "seven builds, one Situation");
  assert.deepEqual([attentionOf(sys, sits[0]!), canvas(sys, SESSION).status, sys.model.calls], ["quiet", "CLEAR", 0]);
  const links = sys.correlator.activeLinks(sits[0]!.id);
  assert.ok(links.slice(1).every((l) => l.tier === "T1" && l.basis.includes("machine_key")), "the reason is recorded on every link");
  // Reversible: the user can split one build out, and it stays out.
  const eventId = sys.log.byObject(`x${n}`)!.id;
  assert.ok(decide(sys, SESSION, { kind: "split", situationId: sits[0]!.id, eventId }).ok);
  assert.equal(sys.store.all(SESSION).filter((s) => s.state !== "merged").length, 2);
  // Another app from the same sender is its own Situation; a human with the same subject is never grouped by key.
  arrive(sys, [msg(TF, "OtherApp 1.0.0 (1) for iOS is now available to test.", T(9))]);
  assert.equal(sys.store.all(SESSION).filter((s) => s.state !== "merged").length, 3);
  const h = build(); h.model.extract = silent;
  arrive(h, [msg("ana@partner.example", "ExampleApp 2.1.0 (1) for iOS is now available to test.", T(8)), msg("ana@partner.example", "ExampleApp 2.1.1 (2) for iOS is now available to test.", T(9))]);
  assert.equal(h.store.all(SESSION).length, 2, "a person's two mails in two threads are not grouped by a machine key");
});

test("A7 one support case is one Situation and one surface; a reply on it is something to know, and routine repeats do not hide it", () => {
  const sys = build();
  const support = bot(sys, "no-reply-support@cloud.example");
  arrive(sys, [
    msg(support, "Cloud Support: You have opened a new Support case: 100000000000001", T(8)),
    msg(support, "[Case 100000000000001] New correspondence added", T(9)),
    msg(support, "RE:[CASE 100000000000001] Quota Increase: Model service", T(10)),
    msg(support, "[Case 100000000000002] New correspondence added", T(10, 30)),
  ]);
  const all = sys.store.all(SESSION);
  assert.equal(all.length, 2, "two cases, two Situations");
  // The subject cannot say whether support is asking something or only reporting: a reply is shown (must know), it
  // does not claim a decision, and it is never quiet.
  assert.equal(all.filter((s) => attentionOf(sys, s) === "must_know" && s.stateCause === "NOTICE_MUST_KNOW").length, 2);
  const first = sitOf(sys, `x${n - 3}`);
  assert.deepEqual(situationView(sys, SESSION, first.id)!.notices.map((x) => [x.status, x.demand]), [["open", "know"], ["open", "know"], ["open", "know"]], "the case and two replies: one Situation, one surface");
  // A later routine message on the same case does not settle the open reply.
  arrive(sys, [msg(support, "Cloud Support: You have opened a new Support case: 100000000000001", T(11))]);
  assert.equal(sys.store.get(first.id).stateCause, "NOTICE_MUST_KNOW");
  assert.deepEqual([canvas(sys, SESSION).mustKnow, canvas(sys, SESSION).status], [2, "MUST_KNOW"]);
});

test("A8 review findings: good news settles only what it is about; grouping never hides a second obligation; attention is live", () => {
  // Unauthenticated "+tag" From: not the user, so it cannot settle a customer's possible ask, and its own request is guarded.
  const i = build(); i.model.extract = silent;
  arrive(i, [{ ...OBJECTS.m1!, objectId: "q1", author: MARTA, participants: [MARTA, SELF], title: "Budget", body: "Sam, could you approve the budget before Friday? Reference ZXCANARY210.", occurredAt: T(8) }]);
  arrive(i, [{ ...OBJECTS.m1!, objectId: "q2", author: "sam+anything@syncorp.example", participants: ["sam+anything@syncorp.example", MARTA], title: "Re: Budget", body: "Approved. Reference ZXCANARY211.", occurredAt: T(9) }]);
  assert.equal(canvas(i, SESSION).status, "NEEDS_YOU");
  const f = build(); f.model.extract = silent;
  arrive(f, [{ ...OBJECTS.m1!, objectId: "w1", containerId: "th-w1", author: "sam+contact-form@syncorp.example", participants: ["sam+contact-form@syncorp.example", SELF], title: "Contact form", body: "Could you please call me back before Friday? Reference ZXCANARY212.", occurredAt: T(8) }]);
  assert.deepEqual([sitOf(f, "w1").stateCause, canvas(f, SESSION).status], ["POSSIBLE_ASK", "NEEDS_YOU"]);

  // Nothing in a later subject closes a notice: another product's payment, a threat that mentions payment, a routine
  // closure, a part payment, real good news. None of them lowers the decline: real good news only asks for confirmation.
  const acme = "billing-noreply@mail.acme.example";
  for (const later of ["Acme Domains: We've received your payment for example.org", "Acme Workspace will be suspended unless payment has been received by Friday", "Your Acme Workspace session has been closed", "No action needed: Acme Workspace maintenance completed", "Partial payment received for Acme Workspace, balance still due for example.org"]) {
    const sys = build(); bot(sys, acme);
    arrive(sys, [msg(acme, "Payment failure: Acme Workspace Business for example.org", T(8))]);
    arrive(sys, [msg(acme, later, T(9))]);
    assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU", later);
  }
  // Phase 3G: the same product's receipt for the same account, later, is the sender's own settlement: handled.
  { const sys = build(); bot(sys, acme); arrive(sys, [msg(acme, "Payment failure: Acme Workspace Business for example.org", T(8))]); arrive(sys, [msg(acme, "Acme Workspace: We've received your payment for example.org", T(9))]); assert.equal(canvas(sys, SESSION).status, "CLEAR", "same sender, same account, later: superseded"); }
  // Good news that occurred BEFORE the failure is not even a hint.
  const order = build(); bot(order, acme);
  arrive(order, [msg(acme, "Acme Workspace: We've received your payment for example.org", T(7))]);
  arrive(order, [msg(acme, "Acme Workspace: Payment was declined for example.org", T(8))]);
  assert.ok(order.store.all(SESSION).some((x) => x.stateCause === "CONSEQUENTIAL_NOTICE"));

  // References keep their whole number; numbers in a consequential subject identify what it is about.
  const inv = "no-reply@ledger.example";
  assert.notEqual(machineKey(inv, "Invoice INV-2026-0001 is overdue"), machineKey(inv, "Invoice INV-2026-0002 is overdue"));
  assert.notEqual(machineKey(inv, "Case 1234-5678 updated"), machineKey(inv, "Case 1234-9999 has been resolved"));
  assert.notEqual(machineKey(inv, "Order 2024 1234 delayed"), machineKey(inv, "Order 2024 5678 delayed"));
  assert.notEqual(machineKey(inv, "Payment failed for order 4821A7"), machineKey(inv, "We've received your payment for order 4821B9"), "letters are part of a reference");
  assert.notEqual(machineKey(inv, "Case 111100: payment failed for order 222200"), machineKey(inv, "Case 111100: payment received for order 333300"), "every reference in the subject is part of the key");
  assert.notEqual(machineKey(inv, "Budget alert for account 111122223333 exceeded your threshold"), machineKey(inv, "Budget alert for account 444455556666 exceeded your threshold"));
  assert.equal(machineKey("x@mail.shop.co.uk", "Your order 12345 has shipped")!.startsWith("shop.co.uk|"), true);
  const two = build(); bot(two, inv);
  arrive(two, [msg(inv, "Invoice 101 is now overdue", T(8)), msg(inv, "Invoice 102 is now overdue", T(9))]);
  assert.equal(two.store.all(SESSION).length, 2, "two invoices, two Situations");
  // Identical consequential subjects with no reference (two merchants on one platform address): together, both open, neither replaces the other.
  const plat = build(); const pay = bot(plat, "no-reply@payments.example");
  arrive(plat, [msg(pay, "Your payout could not be processed", T(8)), msg(pay, "Your payout could not be processed", T(9))]);
  const ps = plat.store.all(SESSION);
  assert.equal(ps.length, 1);
  assert.deepEqual(situationView(plat, SESSION, ps[0]!.id)!.notices.map((x) => x.status), ["open", "open"]);

  // A split is remembered for the key: the next build stays out of the Situation the user took it from... and joins nothing by force.
  const sp = build(); const tf = bot(sp, "testflight_no_reply@email.vendor.example");
  arrive(sp, [msg(tf, "ExampleApp 2.1.0 (1) for iOS is now available to test.", T(8)), msg(tf, "ExampleApp 2.1.1 (2) for iOS is now available to test.", T(8, 5))]);
  const group = sp.store.all(SESSION)[0]!;
  assert.ok(decide(sp, SESSION, { kind: "split", situationId: group.id, eventId: sp.log.byObject(`x${n}`)!.id }).ok);
  arrive(sp, [msg(tf, "ExampleApp 2.1.2 (3) for iOS is now available to test.", T(9))]);
  assert.equal(sp.correlator.eventsOf(group.id).length, 1, "the correction is learned");

  // Attention is computed, not remembered: a deferral that comes due reads needs_you before any timer runs.
  const d = build(); d.model.extract = silent;
  arrive(d, [{ ...OBJECTS.m1!, objectId: "fy", containerId: "th-fy", author: MARTA, participants: [MARTA, SELF], title: "FYI", body: "Just letting everyone know the review went well. Reference ZXCANARY213.", occurredAt: T(8) }]);
  const ds = sitOf(d, "fy");
  assert.ok(decide(d, SESSION, { kind: "defer", situationId: ds.id, until: new Date(d.clock.nowMs() + 3_600_000).toISOString() }).ok);
  assert.equal(situationView(d, SESSION, ds.id)!.attention, "watching");
  d.clock.advance(2 * 3_600_000);
  assert.equal(situationView(d, SESSION, ds.id)!.attention, "needs_you");
  assert.ok(decide(d, SESSION, { kind: "dismiss", situationId: ds.id }).ok);
  assert.equal(situationView(d, SESSION, ds.id)!.attention, "quiet");
});

test("A9 an unproven From equal to the user's address is a stranger for attention: its ask is put to the user and nothing it says settles anything", () => {
  const forged = (body: string, participants: string[], extract: () => ExtractOutput) => {
    const sys = build(); sys.model.extract = extract;
    sys.log.ingest({ tenantId: SESSION.tenantId, userId: SESSION.userId, source: "gmail", type: "message.received", providerRef: { connector: "gmail", accountId: OBJECTS.m1!.accountId, objectId: "f1", containerId: "th-f1", revision: "r" },
      occurredAt: T(8), meta: { author: SELF, participants, title: "Deposit", tokens: [], links: [], attachmentNames: [] } });
    sys.provider.put({ ...OBJECTS.m1!, objectId: "f1", containerId: "th-f1", author: SELF, participants, title: "Deposit", body, occurredAt: T(8) });
    sys.provider.toEvent("f1");
    arrive(sys, []);
    return sys;
  };
  // No indicator in the body, a third party copied, the model names the ask: it is owed by the user, not "waited on".
  const a = forged("Wire the deposit to the new account today. The contract is void otherwise. Reference ZXCANARY220.", [SELF, "third@elsewhere.example"], () => ({ ...silent(), asks: [{ topics: [], what: "Wire the deposit", dueStated: true }] }));
  const as = sitOf(a, "f1");
  assert.deepEqual([as.state, as.kind, canvas(a, SESSION).status], ["needs_user", "reply_owed", "NEEDS_YOU"]);
  // A possible ask from it is not settled by the user's own later message (forwarding the thread to a teammate).
  const b = forged("Could you wire the deposit before Friday? Reference ZXCANARY221.", [SELF, "third@elsewhere.example"], silent);
  assert.equal(sitOf(b, "f1").stateCause, "POSSIBLE_ASK");
  arrive(b, [{ ...OBJECTS.m1!, objectId: "f2", containerId: "th-f1", author: SELF, participants: [SELF, "iker@syncorp.example"], title: "Fwd: Deposit", body: "Iker, see below. Reference ZXCANARY222.", occurredAt: T(9) }]);
  assert.deepEqual([sitOf(b, "f1").stateCause, canvas(b, SESSION).status], ["POSSIBLE_ASK", "NEEDS_YOU"]);
  // The user's own Sent mail still works as before: their question to someone else is theirs.
  const c = build(); c.model.extract = () => ({ ...silent(), asks: [{ topics: [], what: "Send the figures", dueStated: false }] });
  arrive(c, [{ ...OBJECTS.m1!, objectId: "s9", containerId: "th-s9", author: SELF, participants: [SELF, MARTA], title: "Figures", body: "Marta, could you send the figures? Reference ZXCANARY223.", occurredAt: T(8) }]);
  assert.deepEqual([sitOf(c, "s9").kind, canvas(c, SESSION).status], ["waiting_on_other", "CLEAR"]);
});

test("A10 proof of the user's own mail is account-backed only; an unproven self-to-self ask closes only by the user's word", () => {
  const ALT = "sam.rivera@syncorp-other.example";
  const ev = (author: string, participants: string[], extra: Record<string, unknown> = {}) => ({ tenantId: SESSION.tenantId, userId: SESSION.userId, source: "gmail" as const, type: "message.received" as const,
    providerRef: { connector: "gmail" as const, accountId: OBJECTS.m1!.accountId, objectId: "v", containerId: "v", revision: "r" }, occurredAt: T(8), id: "e", dedupeKey: "d", observedAt: T(8), trust: "provider_content_untrusted" as const,
    meta: { author, participants, title: "t", tokens: [], links: [], attachmentNames: [], ...extra } });
  const sys = build(); sys.graph.addIdentity(sys.graph.selfId(), ALT, "user_confirmed");
  assert.equal(verifiedFromSelf(sys.graph, { ...ev(SELF, [SELF, MARTA]), type: "message.sent" }), true, "the mailbox's own Sent mail");
  assert.equal(verifiedFromSelf(sys.graph, { ...ev(MARTA, [MARTA, SELF]), type: "message.sent" }), false, "sent, but not by a self address");
  // Nothing read from the message itself is proof: not the address, not an authentication flag, not who it is addressed to.
  for (const e of [ev(ALT, [ALT, "editor@dailypost.example"]), ev(ALT, [ALT, "editor@dailypost.example"], { descriptor: { senderAuth: "dmarc_pass" } }), ev(SELF, [SELF]), ev(SELF, [SELF, MARTA], { descriptor: { senderAuth: "dmarc_pass" } })]) assert.equal(verifiedFromSelf(sys.graph, e), false);

  // An unproven "from me, to me" ask with a topic is not closed by the user's later mail to anyone: only by their word.
  const f = build();
  f.model.extract = () => ({ ...silent(), asks: [{ topics: ["timeline"], what: "Confirm the migration date", dueStated: false }] });
  f.log.ingest({ tenantId: SESSION.tenantId, userId: SESSION.userId, source: "gmail", type: "message.received", providerRef: { connector: "gmail", accountId: OBJECTS.m1!.accountId, objectId: "g1", containerId: "th-g1", revision: "r" },
    occurredAt: T(8), meta: { author: SELF, participants: [SELF, "third@elsewhere.example"], title: "Migration", tokens: [], links: [], attachmentNames: [] } });
  f.provider.put({ ...OBJECTS.m1!, objectId: "g1", containerId: "th-g1", author: SELF, participants: [SELF, "third@elsewhere.example"], title: "Migration", body: "Tell me when the migration completes. Reference ZXCANARY230.", occurredAt: T(8) });
  f.provider.toEvent("g1"); arrive(f, []);
  const fs = sitOf(f, "g1");
  assert.equal(fs.state, "needs_user");
  f.model.extract = () => ({ ...silent(), answers: ["timeline"], facts: [{ topic: "timeline", text: "Migration completes 15 November", value: { type: "date", value: "15 November" } }] });
  arrive(f, [{ ...OBJECTS.m1!, objectId: "g2", containerId: "th-g1", author: SELF, participants: [SELF, "iker@syncorp.example"], title: "Fwd: Migration", body: "Iker, the migration completes on 15 November. Reference ZXCANARY231.", occurredAt: T(9) }]);
  assert.deepEqual([situationView(f, SESSION, fs.id)!.asks[0]!.status, canvas(f, SESSION).status], ["open", "NEEDS_YOU"]);
  assert.ok(decide(f, SESSION, { kind: "confirm_resolved", situationId: fs.id, itemId: situationView(f, SESSION, fs.id)!.asks[0]!.id }).ok);
  assert.equal(canvas(f, SESSION).status, "CLEAR");
});

/** Lazy import helper so the top of the file stays focused on the modules under test. */
function await_import(): { runTurn: typeof import("../src/orchestrator.ts").runTurn } { return orchestrator; }
import * as orchestrator from "../src/orchestrator.ts";

test("A11 aging: a generic 'action required' notice is Now for 14 days, then worth knowing; a failed payment never ages; a one-time code is quiet; confirmations never raise", () => {
  const sys = build();
  const vendor = bot(sys, "no-reply@portal.vendor.example");
  arrive(sys, [msg(vendor, "[Reminder - Action Required] Verify your seller account details", T(8))]);
  const sit = sitOf(sys, `x${n}`);
  assert.equal(attentionOf(sys, sit), "needs_you");
  const cloud = bot(sys, "billing-noreply@mail.acme-cloud.example");
  arrive(sys, [msg(cloud, "Acme Workspace: Payment was declined for example.org", T(8, 30))]);
  const pay = sitOf(sys, `x${n}`);
  assert.equal(attentionOf(sys, pay), "needs_you");
  sys.clock.advance(13 * 86_400_000);
  assert.equal(attentionOf(sys, sys.store.get(sit.id)), "needs_you", "day 13: still the user's to act on");
  sys.clock.advance(2 * 86_400_000);
  assert.equal(attentionOf(sys, sys.store.get(sit.id)), "must_know", "day 15: a weeks-old generic reminder is something to know, not a thing in Now");
  assert.equal(attentionOf(sys, sys.store.get(pay.id)), "needs_you", "day 15: a declined payment is an obligation until the user closes it");
  // One-time codes: never Now; quiet.
  const auth = bot(sys, "no-reply@accounts.example");
  arrive(sys, [msg(auth, "Your verification code is 482913", T(9))]);
  const code = sitOf(sys, `x${n}`);
  assert.equal(attentionOf(sys, code), "quiet");
  assert.equal(isTimeBoundCode("OTP for login"), true);
  assert.equal(isTimeBoundCode("Your sign-in code"), true);
  assert.equal(isTimeBoundCode("Payment was declined"), false);
  // Confirmations of a done thing never become "the message says you must act".
  assert.equal(isConfirmationOnly("Thanks! Your booking is confirmed at Cottage Inn"), true);
  assert.equal(isConfirmationOnly("You shared some Google Account data with Claude"), false, "a data grant is a security matter, not a confirmation");
  assert.equal(isConfirmationOnly("Your Google data has been exported"), false);
  assert.equal(isConfirmationOnly("Payment received for invoice 4471"), false, "payments are judged by their family, never suppressed as confirmations");
  assert.equal(isConfirmationOnly("Your booking was cancelled"), false);
  assert.equal(isConfirmationOnly("Confirm your tax residency information"), false);
});
