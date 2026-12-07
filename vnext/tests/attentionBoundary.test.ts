/**
 * Attention boundary (Phase 3A): important is not the same as "needs you". Runs the evaluation fixture through the
 * real intake, understanding, grouping and attention code and checks the level each case lands on, then the
 * invariant that must hold whatever the rules become: header-only evidence may raise attention but never lowers a
 * consequential notice below must_know; uncertainty never becomes quiet; the level is computed from current state.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { attentionOf, explainAttention } from "../src/attention.ts";
import { projectSituation } from "../src/clientProjection.ts";
import { classifyAutomated, demandOf } from "../src/consequence.ts";
import { decide } from "../src/decisionApi.ts";
import { processPending, wake } from "../src/orchestrator.ts";
import { canvas, situationView } from "../src/projection.ts";
import { prepare } from "../src/shadow/intake.ts";
import type { ExtractOutput } from "../src/stubModel.ts";
import { sync, type Sys } from "../src/system.ts";
import type { Attention } from "../src/types.ts";
import { CASES, type FixtureCase, type FixtureMail } from "./attentionBoundary.fixture.ts";
import { ACC, build, SELF, SESSION } from "./fixture.ts";

const silent = (): ExtractOutput => ({ asks: [], commitments: [], facts: [], answers: [], partyClaims: [] });
const at = (h: number) => `2026-10-01T${String(h).padStart(2, "0")}:00:00.000Z`;
const sitOf = (sys: Sys, objectId: string) => sys.store.get(sys.correlator.situationOf(sys.log.byObject(objectId)!.id)!);

/** One case through the real pipeline. `last` is the mail the expectation is about (its final one unless `look`). */
function run(c: FixtureCase): { sys: Sys; last: string } {
  const sys = build();
  for (const a of c.confirmed ?? []) assert.equal(sys.graph.addIdentity(sys.graph.selfId(), a, "user_confirmed"), "added");
  const readings = new Map<string, Partial<ExtractOutput>>();
  sys.model.extract = (text) => ({ ...silent(), ...([...readings].find(([marker]) => text.includes(marker))?.[1] ?? {}) });
  let last = "";
  c.mail.forEach((m, i) => {
    const objectId = `${c.id}-${i}`, marker = `ZXCASE-${c.id}-${i}.`;
    sys.provider.put({ objectId, source: "gmail", accountId: ACC.gmail, containerId: m.thread ?? `th-${objectId}`, kind: "message", author: m.from, participants: [m.from, ...(m.to ?? [SELF])], title: m.subject, body: `${m.body ?? "Automated message."} ${marker}`, occurredAt: at(m.at) });
    const e = sys.provider.toEvent(objectId);
    if (m.notInSent) e.type = "message.received";
    prepare(sys, e, m.category);
    const r = sys.log.ingest(e);
    assert.equal(r.status, "accepted");
    if (r.status === "accepted" && m.verdict) sys.adjudications.set(r.event.id, m.verdict);
    if (m.reading) readings.set(marker, m.reading);
    if (i === (c.look ?? c.mail.length - 1)) last = objectId;
  });
  sync(sys); processPending(sys);
  if (c.acknowledge) {
    const id = sitOf(sys, last).id;
    for (const o of situationView(sys, SESSION, id)!.notices.filter((x) => x.status === "open" || x.status === "conflicted")) assert.ok(decide(sys, SESSION, { kind: "confirm_resolved", situationId: id, itemId: o.id }).ok);
  }
  return { sys, last };
}
const levelOf = (sys: Sys, objectId: string) => explainAttention(sys, sitOf(sys, objectId));
/** One automated mail, end to end, no model verdict. */
const one = (subject: string, category: FixtureMail["category"] = "notification", extra: Partial<FixtureMail> = {}) =>
  run({ id: "one", group: "automated_notice", what: subject, expect: "quiet", mail: [{ from: "no-reply@vendor.example", subject, category, at: 8, ...extra }] });
const SHOWN: Attention[] = ["needs_you", "must_know", "not_fully_understood"];

test("B1 fixture: every kind of mail lands on the smallest useful obligation, and the canvas agrees", () => {
  const got: Record<string, Set<Attention>> = {};
  for (const c of CASES) {
    const { sys, last } = run(c);
    const { level, reason } = levelOf(sys, last);
    assert.equal(level, c.expect, `${c.id} (${c.what}): ${level}/${reason}`);
    if (c.situations) assert.equal(sys.store.all(SESSION).filter((s) => s.state !== "merged").length, c.situations, `${c.id}: Situations`);
    // Anything to decide or to know is never CLEAR; quiet or followed work alone is CLEAR.
    const status = canvas(sys, SESSION).status;
    if (c.expect === "needs_you" || c.expect === "not_fully_understood") assert.equal(status, "NEEDS_YOU", c.id);
    if (c.expect === "must_know") assert.equal(status, "MUST_KNOW", c.id);
    if (c.expect === "quiet" || c.expect === "watching") assert.equal(status, "CLEAR", c.id);
    (got[c.group] ??= new Set()).add(level);
  }
  // Every group is represented, and the boundary runs through each of them.
  for (const g of ["direct_ask", "automated_notice", "security", "billing", "support_case", "repetitive", "own_outbound", "noise"]) assert.ok(got[g]!.size >= 2, g);
});

test("B2 demand is the strongest of the families; there is nothing below 'know'; an unknown family is 'act'", () => {
  assert.equal(demandOf(["payment_failure"]), "act");
  assert.equal(demandOf(["deprecation"]), "know");
  assert.equal(demandOf(["support_case_opened"]), "know");
  assert.equal(demandOf(["deprecation", "action_required"]), "act");
  assert.equal(demandOf(["deprecation", "action_advised"]), "know");
  assert.equal(demandOf(["security_alert", "security_violation"]), "act");
  assert.equal(demandOf(["unclassified"]), "know");
  assert.equal(demandOf(["some_future_family"]), "act");
  // Wording decides, not the sender: "required" and "advised" differ; "no action required" raises nothing by itself.
  const fam = (s: string) => classifyAutomated(s).families;
  assert.deepEqual(fam("Action required: confirm your tax details"), ["action_required"]);
  assert.deepEqual(fam("Action recommended: rotate your access keys"), ["action_advised"]);
  assert.deepEqual(fam("Migration required: move to API v2"), ["deprecation"]);
  assert.deepEqual(fam("No action required: maintenance completed"), []);
  assert.deepEqual(fam("Suspicious sign-in attempt blocked"), ["security_alert", "auth_security"]);
  assert.deepEqual(fam("Your account may have been compromised"), ["security_violation"]);
  assert.deepEqual(fam("Cloud Support: You have opened a new Support case: 100000000000001"), ["support_case_opened"]);
});

test("B3 the invariant: a subject that matches a consequential family is shown, in every category, whatever else it says", () => {
  // One or more per family, each with the words the reviews used to try to lower it: acknowledgement, routine and
  // informational markers, "no action required", relative deadlines.
  const subjects = [
    "Acme Workspace: Payment was declined for example.org", "[Notification] Your card was declined - we received your request", "Routine notice: your invoice INV-1 is past due",
    "Informational: your project is at risk of suspension", "No action required unless you act now: account will be suspended in 48 hours", "We received your ticket. Action required: confirm your identity",
    "[Notification] Action advised: rotate your keys", "[Notification] Routine retirement of your storage tasks - rotate your certificates", "FYI: your plan is being discontinued and messages are purged",
    "No action required yet: runtime deprecated", "Acknowledged: high security violation found", "Security alert: verify your identity now", "Routine: new login to Tracker",
    "We have received your request: budget exceeding your alert threshold", "Your flight has been delayed by 48 hours", "Cloud Support: You have opened a new Support case: 100000000000001",
    "[Case 100000000000001] New correspondence added", "Your password was changed - we received your request", "Your domain example.org is expiring in 48 hours",
  ];
  for (const s of subjects) {
    for (const opts of [{}, { bulk: true }]) {
      const v = classifyAutomated(s, opts);
      assert.equal(v.cls, "AUTOMATED_CONSEQUENTIAL", `${s} ${JSON.stringify(opts)}`);
      assert.ok(["act", "know"].includes(demandOf(v.families)), s);
    }
    for (const category of ["notification", "newsletter"] as const) assert.ok(SHOWN.includes(levelOf(one(s, category).sys, "one-0").level), `${s} as ${category}`);
  }
});

test("B4b rule 2: a notice that only informs is filed as quiet after 30 days; security, cases, travel, dated and human mail stand", () => {
  const later = (id: string, days: number) => {
    const k = run(CASES.find((c) => c.id === id)!);
    k.sys.clock.advance(days * 24 * 3_600_000);
    for (const a of [ACC.gmail, ACC.teams, ACC.cal, ACC.files]) k.sys.leases.renew(a, a === ACC.gmail ? "gmail" : a === ACC.teams ? "teams" : a === ACC.cal ? "google_calendar" : "files");
    return { k, at: levelOf(k.sys, k.last) };
  };
  // A spending alert and an advisory: shown for 30 days, then quiet, kept, with a card that says why and offers no closing action.
  for (const id of ["auto-8", "auto-2"]) {
    assert.deepEqual(later(id, 29).at, { level: "must_know", reason: "NOTICE_KNOW" }, `${id} at 29 days`);
    const { k, at } = later(id, 31);
    assert.deepEqual(at, { level: "quiet", reason: "NOTICE_AGED" }, `${id} at 31 days`);
    const card = projectSituation(k.sys, SESSION, sitOf(k.sys, k.last).id)!;
    assert.deepEqual([card.section, card.attentionLevel, card.candidateSection, card.primaryAction], ["Tidy", "QUIET", "HANDLED", null]);
    assert.match(card.reason, /more than 30 days ago/);
    assert.ok(card.correctionOptions.some((o) => o.correction === "this_is_mine"), "one tap brings it back");
  }
  // What never ages: sign-in and security, a support case, a flight change, a retirement with its date still ahead, a person's mail.
  for (const id of ["sec-5", "sec-6", "sec-7", "sec-8", "case-1", "auto-7", "ask-3"]) assert.notEqual(later(id, 120).at.reason, "NOTICE_AGED", id);
  for (const id of ["sec-5", "sec-8", "case-1", "auto-7"]) assert.equal(later(id, 120).at.level, "must_know", id);
});

test("B4 attention is computed from current state, never from the stored row", () => {
  // An act notice whose stored row is overwritten to look settled still needs the user: the level re-reads the evidence.
  const d = run(CASES.find((c) => c.id === "bill-1")!);
  const sit = sitOf(d.sys, d.last);
  sit.state = "watching"; sit.stateCause = "NOTICE_MUST_KNOW";
  assert.deepEqual([explainAttention(d.sys, sit), canvas(d.sys, SESSION).status], [{ level: "needs_you", reason: "NOTICE_ACTION" }, "NEEDS_YOU"]);
  // A security must-know never ages out by itself: three months later it is still shown (rule 2 ages only notices that merely inform).
  const k = run(CASES.find((c) => c.id === "sec-5")!);
  k.sys.clock.advance(90 * 24 * 3_600_000);
  for (const a of [ACC.gmail, ACC.teams, ACC.cal, ACC.files]) k.sys.leases.renew(a, a === ACC.gmail ? "gmail" : a === ACC.teams ? "teams" : a === ACC.cal ? "google_calendar" : "files");
  assert.deepEqual([levelOf(k.sys, k.last).level, canvas(k.sys, SESSION).status], ["must_know", "MUST_KNOW"]);
  // Only the user's word lowers it further: then it is followed, not shown.
  const id = sitOf(k.sys, k.last).id;
  for (const o of situationView(k.sys, SESSION, id)!.notices.filter((x) => x.status === "open")) assert.ok(decide(k.sys, SESSION, { kind: "confirm_resolved", situationId: id, itemId: o.id }).ok);
  assert.deepEqual([levelOf(k.sys, k.last), canvas(k.sys, SESSION).status], [{ level: "watching", reason: "NOTICE_ACKNOWLEDGED" }, "CLEAR"]);
  // New evidence changes the reason: a payment problem that may be resolving (confirm), then recurs (act).
  const b = run(CASES.find((c) => c.id === "bill-2")!);
  assert.deepEqual(levelOf(b.sys, b.last), { level: "quiet", reason: "NOTICE_SUPERSEDED" }); // Phase 3G: the sender's own later word
  b.sys.provider.put({ objectId: "again", source: "gmail", accountId: ACC.gmail, containerId: "th-again", kind: "message", author: "billing-noreply@mail.acme.example", participants: ["billing-noreply@mail.acme.example", SELF], title: "Acme Workspace: Payment was declined for example.org", body: "Automated message.", occurredAt: at(9) });
  const e = b.sys.provider.toEvent("again"); prepare(b.sys, e, "notification"); b.sys.log.ingest(e); processPending(b.sys);
  assert.deepEqual([levelOf(b.sys, "again"), canvas(b.sys, SESSION).status], [{ level: "needs_you", reason: "NOTICE_ACTION" }, "NEEDS_YOU"]);
  // A "show me later" on a must-know comes back as needing the user, before and after the timer turn (review round 4).
  const f = run(CASES.find((c) => c.id === "sec-8")!);
  const fid = sitOf(f.sys, f.last).id;
  assert.ok(decide(f.sys, SESSION, { kind: "defer", situationId: fid, until: new Date(f.sys.clock.nowMs() + 3_600_000).toISOString() }).ok);
  assert.equal(levelOf(f.sys, f.last).level, "watching");
  f.sys.clock.advance(2 * 3_600_000);
  for (const a of [ACC.gmail, ACC.teams, ACC.cal, ACC.files]) f.sys.leases.renew(a, a === ACC.gmail ? "gmail" : a === ACC.teams ? "teams" : a === ACC.cal ? "google_calendar" : "files");
  assert.equal(levelOf(f.sys, f.last).level, "needs_you", "due, before any timer");
  wake(f.sys);
  assert.deepEqual([levelOf(f.sys, f.last).level, canvas(f.sys, SESSION).status], ["needs_you", "NEEDS_YOU"], "due, after the timer turn");
  // New consequential mail during a deferral shows it again (must know) and KEEPS the user's date (review rounds 5, 6).
  const renew = (sys: Sys) => { for (const a of [ACC.gmail, ACC.teams, ACC.cal, ACC.files]) sys.leases.renew(a, a === ACC.gmail ? "gmail" : a === ACC.teams ? "teams" : a === ACC.cal ? "google_calendar" : "files"); };
  const deferThenRepeat = () => {
    const g = run(CASES.find((c) => c.id === "sec-5")!);
    const gid = sitOf(g.sys, g.last).id;
    assert.ok(decide(g.sys, SESSION, { kind: "defer", situationId: gid, until: new Date(g.sys.clock.nowMs() + 3 * 3_600_000).toISOString() }).ok);
    g.sys.clock.advance(3_600_000); renew(g.sys);
    g.sys.provider.put({ objectId: "again2", source: "gmail", accountId: ACC.gmail, containerId: "th-again2", kind: "message", author: "security@updates.tracker.example", participants: ["security@updates.tracker.example", SELF], title: "New login to Tracker", body: "Automated message.", occurredAt: at(10) });
    const e2 = g.sys.provider.toEvent("again2"); prepare(g.sys, e2, "notification"); g.sys.log.ingest(e2); processPending(g.sys);
    assert.equal(sitOf(g.sys, "again2").id, gid, "the repeat joins the same Situation");
    assert.ok(g.sys.store.get(gid).deferredUntil, "the user's date is kept");
    assert.equal(levelOf(g.sys, g.last).level, "must_know", "shown early: a raise");
    return { g, gid };
  };
  // (a) Not acknowledged: when the date comes it needs the user, before and after the timer turn.
  const a1 = deferThenRepeat();
  a1.g.sys.clock.advance(3 * 3_600_000); renew(a1.g.sys);
  assert.deepEqual(levelOf(a1.g.sys, a1.g.last), { level: "needs_you", reason: "DEFER_DUE" }, "due, before any timer");
  wake(a1.g.sys);
  assert.deepEqual([levelOf(a1.g.sys, a1.g.last).level, canvas(a1.g.sys, SESSION).status], ["needs_you", "NEEDS_YOU"], "due, after the timer turn");
  // (b) Acknowledged before the date: the deferral stands (hidden), then comes back when due, as at the base commit.
  const b1 = deferThenRepeat();
  b1.g.sys.clock.advance(3_600_000); renew(b1.g.sys);
  for (const o of situationView(b1.g.sys, SESSION, b1.gid)!.notices.filter((x) => x.status === "open")) assert.ok(decide(b1.g.sys, SESSION, { kind: "confirm_resolved", situationId: b1.gid, itemId: o.id }).ok);
  assert.deepEqual([levelOf(b1.g.sys, b1.g.last), canvas(b1.g.sys, SESSION).status], [{ level: "watching", reason: "DEFERRED" }, "CLEAR"]);
  b1.g.sys.clock.advance(2 * 3_600_000); renew(b1.g.sys);
  assert.deepEqual(levelOf(b1.g.sys, b1.g.last), { level: "needs_you", reason: "DEFER_DUE" });
  wake(b1.g.sys);
  assert.deepEqual([levelOf(b1.g.sys, b1.g.last).level, b1.g.sys.store.get(b1.gid).stateCause, canvas(b1.g.sys, SESSION).status], ["needs_you", "DEFER_ELAPSED", "NEEDS_YOU"]);
});

test("B5 false-CLEAR protection: lowering 'needs you' never reaches quiet, and uncertainty only raises", () => {
  const subjects: [string, Attention][] = [
    ["Your payment method was declined", "needs_you"], ["Invoice INV-2026-0001 is overdue", "needs_you"], ["Your account will be suspended on Friday", "needs_you"],
    ["Immediate action required on your account", "needs_you"], ["Critical vulnerability found in your project", "needs_you"],
    ["Quota exceeded for your project", "must_know"], ["Your appointment was cancelled", "must_know"], ["Two-factor authentication was added", "must_know"],
    // Who controls the account changed: needs the user unless their own word confirms it (Phase 3A-C brief).
    ["Two-factor authentication was disabled", "needs_you"], ["2-step verification turned off", "needs_you"], ["Your email address was changed", "needs_you"], ["Recovery phone was changed", "needs_you"],
    ["Your recovery options have been updated", "needs_you"], ["Account recovery requested", "needs_you"],
    ["Unusual sign-in activity on your account", "must_know"], ["Action recommended: review your sharing settings", "must_know"],
    ["Legacy API will be retired", "must_know"], ["[Notification] Routine retirement of your legacy API endpoint", "must_know"],
  ];
  for (const [subject, expect] of subjects) assert.equal(levelOf(one(subject).sys, "one-0").level, expect, subject);
  // A notice shown as must-know is still open: the user can acknowledge it, and until then the canvas is not CLEAR.
  const k = run(CASES.find((c) => c.id === "sec-6")!);
  const sit = sitOf(k.sys, k.last);
  assert.deepEqual(situationView(k.sys, SESSION, sit.id)!.notices.map((x) => [x.status, x.demand]), [["open", "know"]]);
  assert.ok(canvas(k.sys, SESSION).situations.some((s) => s.id === sit.id && s.attention === "must_know" && s.reason === "NOTICE_KNOW"), "listed on the canvas with its level");
  assert.ok(decide(k.sys, SESSION, { kind: "dismiss", situationId: sit.id }).ok);
  assert.equal(canvas(k.sys, SESSION).status, "CLEAR");
  // An unread message is never quiet, whatever else is in the Situation.
  const u = run({ id: "u", group: "direct_ask", what: "unreadable", expect: "not_fully_understood", mail: [{ from: "ana@partner.example", subject: "Contract", category: "human", at: 8, body: "x", reading: {} }] });
  u.sys.model.extract = () => ({ failed: "timeout" });
  u.sys.provider.put({ objectId: "u2", source: "gmail", accountId: ACC.gmail, containerId: "th-u-0", kind: "message", author: "ana@partner.example", participants: ["ana@partner.example", SELF], title: "Re: Contract", body: "Second message.", occurredAt: at(9) });
  const e = u.sys.provider.toEvent("u2"); prepare(u.sys, e, "human"); u.sys.log.ingest(e); processPending(u.sys);
  assert.deepEqual([levelOf(u.sys, "u2").level, canvas(u.sys, SESSION).status], ["not_fully_understood", "NEEDS_YOU"]);
  // The unproven-own-address level is reserved for exactly that: a second open item from anyone else is "needs you".
  assert.deepEqual(levelOf(run(CASES.find((c) => c.id === "own-5")!).sys, "own-5-1"), { level: "needs_you", reason: "OPEN_ASK" });
  const o = run(CASES.find((c) => c.id === "own-3")!);
  assert.deepEqual(levelOf(o.sys, o.last), { level: "watching", reason: "WAITING_ON_OTHER" }); // Phase 3G: confirmed outreach is the user's
  assert.equal(canvas(o.sys, SESSION).status, "CLEAR", "followed, not in front of the user");
});

test("B6 review focus: acknowledgements, routine markers, unknown action wording, alerts, good news, deadlines, marketing", () => {
  // Acknowledgement and routine wording with no family is NOT evidence of quiet: outside bulk mail it is left to be
  // judged (not understood until then), never followed silently.
  for (const s of ["We received your request to close your account", "We received your request to reset your password", "Your account is on hold - we have received your ticket",
    "Wire transfer initiated: we received your request", "We received your request: denied", "Acknowledged", "Your request has been received", "[Notification] Informational update about your account",
    "Routine: please respond within 48 hours", "Please respond within 48 hours"]) {
    assert.notEqual(classifyAutomated(s).cls, "AUTOMATED_LOW_VALUE", s);
    assert.equal(levelOf(one(s).sys, "one-0").level, "not_fully_understood", s);
  }
  // Unknown action wording and security alerts with imperatives: at least must-know, whatever the topic.
  for (const s of ["End of life: Runtime 16, upgrade your functions", "Deprecation warning: please migrate", "Security alert: verify your identity now", "Suspicious login - reset your password immediately",
    "Unusual activity on your card - call us", "RE: [Case 1000000001] We need your response to proceed", "Your support ticket was created: we need more information from you", "Your hosting plan is being retired; data will be erased"]) assert.ok(["needs_you", "must_know"].includes(levelOf(one(s).sys, "one-0").level), s);
  // Header good news never lowers a decline. A plain statement for the same account is a hint the user confirms;
  // anything else (review round 4: another product of the same vendor, a "Deposit:" prefix) is not even a hint.
  const BILL = "billing-noreply@mail.acme.example";
  const after = (later: string, first = "Acme Workspace: Payment was declined for example.org") => run({ id: "g", group: "billing", what: later, expect: "needs_you", look: 0, mail: [{ from: BILL, subject: first, category: "notification", at: 6 }, { from: BILL, subject: later, category: "notification", at: 7 }] });
  assert.deepEqual(levelOf(after("Acme Workspace: We've received your payment for example.org").sys, "g-0"), { level: "quiet", reason: "NOTICE_SUPERSEDED" }); // Phase 3G
  for (const [first, later] of [["Jira: Payment failed for example.org", "Confluence: Payment received for example.org"], ["Acme Cloud Storage: Payment was declined for example.org", "Acme Cloud Email: Payment received for example.org"],
    ["Acme Workspace: Payment was declined for example.org", "Acme Workspace Add-on: Payment received for example.org"], ["Invoice INV-2026-0001 is overdue", "Deposit: Payment received for invoice INV-2026-0001"],
    ["Invoice INV-2026-0001 is overdue", "First Instalment: Payment received for invoice INV-2026-0001"], ["Invoice INV-2026-0001 is overdue", "Refund: Payment received for invoice INV-2026-0001"]] as [string, string][]) {
    const g = after(later, first);
    const notice = situationView(g.sys, SESSION, sitOf(g.sys, "g-0").id)!.notices.find((x) => x.families.length > 0)!;
    assert.deepEqual([notice.demand, levelOf(g.sys, "g-0").level, canvas(g.sys, SESSION).status], ["act", "needs_you", "NEEDS_YOU"], `${first} → ${later}`);
  }
  for (const later of ["Acme Workspace: Part payment received for example.org", "Acme Workspace: Payment received for reversal", "Acme Workspace: We've received your payment for example.org - balance still due",
    "Acme Workspace: Insufficient payment received for example.org", "Acme Workspace: Payment was received then charged back for example.org", "Late fee added: payment received",
    "Acme Workspace: Awaiting payment confirmation for example.org", "Acme Workspace: Payment received? Verify for example.org", "Acme Domains: We've received your payment for example.org"]) {
    const g = after(later);
    // The decline is open and keeps "act" (an unjudged later mail may also make the Situation "not understood").
    const decline = situationView(g.sys, SESSION, sitOf(g.sys, "g-0").id)!.notices.find((x) => x.families.includes("payment_failure"))!;
    assert.deepEqual([decline.status, decline.demand, canvas(g.sys, SESSION).status], ["open", "act", "NEEDS_YOU"], later);
    assert.ok(["needs_you", "not_fully_understood"].includes(levelOf(g.sys, "g-0").level), later);
  }
  // Relative deadlines can only raise: there is no date rule that lowers anything. Where the wording is unknown the
  // mail is left to be judged, which is still shown.
  for (const s of ["Your account will be suspended in 48 hours", "Action required within 48 hours"]) assert.equal(levelOf(one(s).sys, "one-0").level, "needs_you", s);
  for (const s of ["Retirement of the legacy API in 48 hours", "Respond in 2 days"]) assert.ok(SHOWN.includes(levelOf(one(s).sys, "one-0").level), s);
  // "Case opened" and closure-with-trouble are never quiet from the header (review round 4, pre-existing).
  for (const s of ["You have opened a new support request #1234", "Ticket 4412 closed - refund rejected", "Case 88123 closed: claim denied"]) assert.ok(SHOWN.includes(levelOf(one(s).sys, "one-0").level), s);
  // A multi-digit countdown is not read as a demand (base wording; review round 5: marketing countdowns). Still shown.
  assert.ok(SHOWN.includes(levelOf(one("Your domain expires in 48 hours").sys, "one-0").level));
  // Marketing wording that looks actionable, in bulk mail: not a demand (these were quiet at the base commit too).
  for (const [s, category] of [["Please update your preferences", "promo"], ["Seats will be limited - book now", "promo"], ["How to migrate your data: a guide", "newsletter"], ["We need your feedback", "promo"],
    ["Weekly digest: 5 things you need to know", "newsletter"], ["Upgrade to Pro before Friday and save 30%", "promo"], ["You have to see this", "promo"], ["No upgrade needed - it just works", "promo"],
    ["Migration required? Not with us", "promo"], ["Your free trial ends in 14 days - upgrade now and save 20%", "promo"], ["Your Pro plan discount ends in 48 hours", "newsletter"],
    ["Your license expires in 60 days - renew early and save 15%", "promo"]] as const) assert.equal(levelOf(one(s, category).sys, "one-0").level, "quiet", s);
  // No rule is slow on a hostile subject.
  const t = Date.now(); classifyAutomated("respond confirm verify received ".repeat(4000)); assert.ok(Date.now() - t < 500);
});
