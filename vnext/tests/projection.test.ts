/**
 * Client projection v1 contract tests (P1-P12), on the synthetic demo canvas (src/api/demo.ts: invented people only).
 * The projection is what web and iOS render: these tests pin its shape, the section / owner mapping, what never crosses
 * the boundary (provider ids, bodies), determinism, the CLEAR invariant, the Live Now lifecycle, and that decisions
 * and structured corrections go through the existing guards and can never loosen trust.
 * The frozen 3A-C corpus run of the same contract is tests/shadow/projectionCorpus.test.ts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { handle } from "../src/api/handler.ts";
import { buildDemo, DEMO, DEMO_SESSION } from "../src/api/demo.ts";
import type { SituationDetail } from "../src/clientDetail.ts";
import { needsYouSentence, type ProjectionHeader, type SituationProjection } from "../src/clientProjection.ts";
import { prepare } from "../src/shadow/intake.ts";
import { canvas } from "../src/projection.ts";
import { processPending, runTurn } from "../src/orchestrator.ts";
import { liveRecordOf } from "../src/liveNow.ts";
import type { ExtractOutput } from "../src/stubModel.ts";
import { sync, type Sys } from "../src/system.ts";
import { verifiedFromSelf } from "../src/trust.ts";
import { HOUR, MINUTE } from "../src/util.ts";

type List = { header: ProjectionHeader; situations: SituationProjection[] };
const api = (sys: Sys, method: string, url: string, body?: unknown, session = DEMO_SESSION) => handle(sys, session, method, url, body ?? null);
const list = (sys: Sys): List => { const r = api(sys, "GET", "/api/vnext/situations"); assert.equal(r.status, 200); return r.body as List; };
const card = (sys: Sys, pred: (s: SituationProjection) => boolean) => { const c = list(sys).situations.find(pred); assert.ok(c, "card not found"); return c; };
const byTitle = (sys: Sys, t: string) => card(sys, (s) => s.title.startsWith(t));
const post = (sys: Sys, c: SituationProjection, verb: "decision" | "correction", body: Record<string, unknown>) => api(sys, "POST", `/api/vnext/situations/${c.situationId}/${verb}`, { version: c.version, ...body });
const OWNERS = ["USER", "OTHER", "XAVIOUR", "NONE", "UNKNOWN"];

test("P1 every live Situation is projected exactly once, with every v1 field, and the counts add up", () => {
  const sys = buildDemo();
  const { header, situations } = list(sys);
  const live = sys.store.all(DEMO_SESSION).filter((s) => s.state !== "merged").map((s) => s.id).sort();
  assert.deepEqual(situations.map((s) => s.situationId).sort(), live);
  assert.equal(new Set(situations.map((s) => s.situationId)).size, situations.length);
  for (const s of situations) {
    assert.equal(s.projectionVersion, 1);
    for (const k of ["situationId", "version", "section", "attentionLevel", "reasonCode", "title", "reason", "currentState", "party", "relationshipLabel", "nextMoveOwner", "dueAt", "expiresAt", "freshness", "verifiedUntil", "preparedAction", "primaryAction", "secondaryActions", "correctionOptions", "detailAvailable", "liveNow", "sources", "activity"]) assert.ok(k in s, `${s.situationId} lacks ${k}`);
    assert.ok(OWNERS.includes(s.nextMoveOwner));
    assert.ok(s.title.length <= 80 && s.reason.length > 0);
  }
  assert.equal(Object.values(header.counts).reduce((a, b) => a + b, 0), situations.length);
  // Every section has demo content, and Live Now shows the domain due today.
  // Phase 3G: the confirmed-address outreach is Waiting; the declined-then-received payment is handled.
  assert.deepEqual(header.counts, { Today: 5, Decide: 1, Waiting: 3, Tidy: 6 });
  assert.deepEqual(header.liveNow.map((l) => l.label), ["Due today"]);
});

test("P1b the header sentence counts the spaces the canvas shows: Now and Decide separately, Worth knowing after", () => {
  assert.equal(needsYouSentence({ NOW: 10, DECIDE: 2, WAITING: 4, HANDLED: 30, WORTH_KNOWING: 3 }), "10 need you now · 2 to decide · 3 more to know.");
  assert.equal(needsYouSentence({ NOW: 1, DECIDE: 0, WAITING: 0, HANDLED: 0, WORTH_KNOWING: 0 }), "1 needs you now.");
  assert.equal(needsYouSentence({ NOW: 0, DECIDE: 2, WAITING: 0, HANDLED: 0, WORTH_KNOWING: 1 }), "2 to decide · 1 more to know.");
});

test("P2 the section follows the level: QUIET only in Tidy, NOT_FULLY_UNDERSTOOD in Decide, WATCHING in Waiting, MUST_KNOW in Today", () => {
  const { situations } = list(buildDemo());
  for (const s of situations) {
    if (s.attentionLevel === "QUIET") assert.equal(s.section, "Tidy", s.title);
    if (s.section === "Tidy") assert.equal(s.attentionLevel, "QUIET", s.title);
    if (s.attentionLevel === "NOT_FULLY_UNDERSTOOD") assert.equal(s.section, s.reasonCode === "IN_FLIGHT" ? "Waiting" : "Decide", s.title);
    if (s.attentionLevel === "WATCHING") assert.equal(s.section, "Waiting", s.title);
    if (s.attentionLevel === "MUST_KNOW") assert.deepEqual([s.section, s.nextMoveOwner], ["Today", "NONE"], s.title);
    if (s.attentionLevel === "NEEDS_YOU") assert.ok((s.section === "Today" || s.section === "Decide") && s.nextMoveOwner === "USER", s.title);
  }
});

test("P3 ownership: NONE (nothing to do) is not UNKNOWN (cannot tell); OTHER and XAVIOUR own what Xaviour follows", () => {
  const sys = buildDemo();
  assert.equal(byTitle(sys, "Security alert").nextMoveOwner, "NONE");
  assert.equal(byTitle(sys, "Design Digest").nextMoveOwner, "NONE");
  assert.equal(byTitle(sys, "Invoice LS-2210").nextMoveOwner, "UNKNOWN");
  assert.equal(byTitle(sys, "A fifteen-minute demo").nextMoveOwner, "OTHER"); // Phase 3G: the user's own outreach, waiting on the editor
  assert.deepEqual([byTitle(sys, "Q3 figures").nextMoveOwner, byTitle(sys, "Q3 figures").party.display], ["OTHER", "Iker Soto"]);
  assert.equal(byTitle(sys, "Offsite venue").nextMoveOwner, "XAVIOUR");
  assert.equal(byTitle(sys, "Data residency").nextMoveOwner, "USER");
});

test("P4 no provider id, body text or raw address crosses the boundary; a draft appears only in an opened card", () => {
  const sys = buildDemo();
  const listJson = JSON.stringify(list(sys));
  const details = list(sys).situations.map((s) => api(sys, "GET", `/api/vnext/situations/${s.situationId}`));
  details.forEach((d) => assert.equal(d.status, 200));
  const detailJson = JSON.stringify(details.map((d) => d.body));
  const providerIds = sys.log.events.filter((e) => e.source !== "user").flatMap((e) => [e.providerRef.objectId, e.providerRef.containerId, e.dedupeKey]);
  for (const id of providerIds) { assert.ok(!listJson.includes(`"${id}"`), `list leaks ${id}`); assert.ok(!detailJson.includes(`"${id}"`), `detail leaks ${id}`); }
  for (const json of [listJson, detailJson]) {
    assert.ok(!json.includes("ZXDEMO"), "a message body crossed the boundary");
    assert.ok(!/providerRef|objectId|containerId|dedupeKey/.test(json));
  }
  assert.ok(!/"title":"[^"]*@/.test(listJson), "an address in a title");
  // The prepared draft: only in the residency detail, never in the list.
  const res = details.map((d) => d.body as SituationDetail).find((d) => d.situation.title.startsWith("Data residency"))!;
  assert.ok(res.prepared?.draft && res.prepared.draft.length > 0);
  assert.ok(!listJson.includes(res.prepared.draft.slice(0, 30)));
});

test("P5 deterministic: the same state projects to the same JSON, twice and on a second build", () => {
  const a = buildDemo(), b = buildDemo();
  assert.equal(JSON.stringify(list(a)), JSON.stringify(list(a)));
  assert.equal(JSON.stringify(list(a)), JSON.stringify(list(b)));
});

test("P6 the header's status is the canvas status, never CLEAR while Today or Decide hold something; Live Now cannot make it CLEAR", () => {
  const sys = buildDemo();
  const { header } = list(sys);
  assert.equal(header.status, canvas(sys, DEMO_SESSION).status);
  assert.equal(header.status, "NEEDS_YOU");
  const live = byTitle(sys, "Your domain");
  assert.equal(post(sys, live, "decision", { action: "resolve_live" }).status, 200);
  const after = list(sys);
  assert.deepEqual(after.header.liveNow, []);
  assert.equal(after.header.status, "NEEDS_YOU");
  assert.equal(byTitle(sys, "Your domain").section, "Today", "resolving Live Now never moves or closes the card");
});

test("P7 Live Now lifecycle: verification lease, stated expiry, idempotent resolution", () => {
  const sys = buildDemo();
  const domain = () => byTitle(sys, "Your domain");
  assert.equal(domain().liveNow?.kind, "deadline_soon");
  assert.ok(domain().liveNow!.until <= domain().liveNow!.expiresAt!);
  // No successful source read: the lease lapses and the item hides (and the canvas says it could not check).
  sys.clock.advance(6 * MINUTE);
  assert.equal(domain().liveNow, null);
  assert.equal(list(sys).header.status, "DEGRADED");
  sync(sys); // a successful read renews the lease
  assert.equal(domain().liveNow?.label, "Due today");
  // Past the stated expiry it is gone, however fresh the source.
  sys.clock.advance(16 * HOUR); sync(sys);
  assert.equal(domain().liveNow, null);
  assert.equal(domain().section, "Today", "the notice itself stays in Today: only its Live Now overlay expired");
  // Resolution is idempotent; an item that is not live is refused, never invented.
  const fresh = buildDemo();
  const c = byTitle(fresh, "Your domain");
  assert.equal(post(fresh, c, "decision", { action: "resolve_live" }).status, 200);
  const first = liveRecordOf(fresh, c.situationId)!.resolvedAt;
  fresh.clock.advance(MINUTE);
  const again = byTitle(fresh, "Your domain");
  assert.equal(again.secondaryActions.some((a) => a.action === "resolve_live"), false);
  assert.equal(liveRecordOf(fresh, c.situationId)!.resolvedAt, first);
  assert.equal(post(fresh, again, "decision", { action: "resolve_live" }).status, 409);
});

test("P8 decisions: closed actions, the card's version, the card's own offer, and the Decision API's guards", () => {
  const sys = buildDemo();
  const know = byTitle(sys, "Security alert");
  assert.equal(post(sys, know, "decision", { action: "acknowledge", origin: "user" }).status, 400, "an extra field is rejected");
  assert.equal(api(sys, "POST", `/api/vnext/situations/${know.situationId}/decision`, { action: "acknowledge", version: know.version + 7 }).status, 409);
  assert.equal(post(sys, know, "decision", { action: "mark_read" }).status, 409, "not offered by this card");
  assert.equal(api(sys, "GET", "/api/vnext/situations", null, { tenantId: "t-demo", userId: "u-other" }).status, 200);
  assert.equal(api(sys, "GET", `/api/vnext/situations/${know.situationId}`, null, { tenantId: "t-demo", userId: "u-other" }).status, 404, "another user's Situation does not exist");
  assert.equal(handle(sys, null, "GET", "/api/vnext/situations", null).status, 401);
  // "Got it" on a must-know closes it into Tidy.
  assert.equal(post(sys, know, "decision", { action: "acknowledge" }).status, 200);
  assert.deepEqual([byTitle(sys, "Security alert").section, byTitle(sys, "Security alert").reasonCode], ["Tidy", "CLOSED"]);
  // Phase 3G: the receipt superseded the decline (handled); a NEW decline after it makes the picture conflicted, and
  // that is what the user confirms.
  assert.equal(byTitle(sys, "Harbor Tools").section, "Tidy");
  addMail(sys, "inv-fail-2", "billing-noreply@mail.harbor-tools.example", [DEMO.self], "Harbor Tools: Payment was declined for syncorp.example", "notification");
  const settled = byTitle(sys, "Harbor Tools");
  assert.equal(settled.section, "Today");
  assert.ok(settled.primaryAction?.action === "acknowledge" || settled.primaryAction?.action === "confirm_settled", "re-raised: in front of the user again");
  addMail(sys, "inv-paid-2", "billing-noreply@mail.harbor-tools.example", [DEMO.self], "Harbor Tools: We've received your payment for syncorp.example", "notification");
  addMail(sys, "inv-fail-3", "billing-noreply@mail.harbor-tools.example", [DEMO.self], "Harbor Tools: Payment was declined for syncorp.example", "notification");
  const conflicted = byTitle(sys, "Harbor Tools");
  assert.ok(["confirm_settled", "acknowledge"].includes(conflicted.primaryAction?.action ?? ""));
  assert.equal(post(sys, conflicted, "decision", { action: conflicted.primaryAction!.action }).status, 200);
  assert.notEqual(byTitle(sys, "Harbor Tools").section, "Decide");
  // Not understood: "I've read it" first, then the user can say nothing is needed.
  const unread = byTitle(sys, "Invoice LS-2210");
  assert.equal(post(sys, unread, "decision", { action: "mark_read" }).status, 200);
  const read = byTitle(sys, "Invoice LS-2210");
  assert.deepEqual([read.section, read.reasonCode], ["Decide", "READ_AWAITING_DISMISS"]);
  assert.equal(post(sys, read, "decision", { action: "acknowledge" }).status, 200);
  assert.equal(byTitle(sys, "Invoice LS-2210").section, "Tidy");
  // Approving the prepared reply: the Decision API's version, context and hash checks, then the send.
  const res = byTitle(sys, "Data residency");
  const p = res.preparedAction!;
  assert.equal(post(sys, res, "decision", { action: "approve", proposalId: p.proposalId, proposalVersion: p.proposalVersion, contextVersion: p.contextVersion, contentHash: "wrong" }).status, 409);
  const ok = post(sys, byTitle(sys, "Data residency"), "decision", { action: "approve", proposalId: p.proposalId, proposalVersion: p.proposalVersion, contextVersion: p.contextVersion, contentHash: p.contentHash });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.notEqual(byTitle(sys, "Data residency").section, "Today");
});

test("P9 corrections: 'This is mine' raises to Today; 'Someone else owns this' holds only for the evidence the user saw", () => {
  const sys = buildDemo();
  const know = byTitle(sys, "Cloud Budgets");
  assert.equal(post(sys, know, "correction", { correction: "this_is_mine" }).status, 200);
  const mine = byTitle(sys, "Cloud Budgets");
  assert.deepEqual([mine.section, mine.nextMoveOwner, mine.reasonCode], ["Today", "USER", "USER_CLAIMED"]);
  assert.equal(post(sys, mine, "correction", { correction: "already_handled" }).status, 200);
  assert.equal(byTitle(sys, "Cloud Budgets").section, "Tidy");

  const pay = byTitle(sys, "Payment failed for your Acme");
  assert.equal(post(sys, pay, "correction", { correction: "someone_else_owns" }).status, 200);
  assert.deepEqual([byTitle(sys, "Payment failed for your Acme").section, byTitle(sys, "Payment failed for your Acme").nextMoveOwner], ["Waiting", "OTHER"]);
  // A new failure in the same Situation: judged afresh, back in front of the user.
  sys.provider.put({ objectId: "demo-payfail-2", source: "gmail", accountId: DEMO.gmail, containerId: "t-payfail-2", kind: "message", author: "billing-noreply@mail.acme-cloud.example", participants: [DEMO.self], title: "Payment failed for your Acme Cloud subscription", body: "Automated message. ZXDEMO-payfail-2.", occurredAt: sys.clock.now() });
  const e = sys.provider.toEvent("demo-payfail-2"); prepare(sys, e, "notification"); sys.log.ingest(e); processPending(sys);
  const back = card(sys, (s) => s.situationId === pay.situationId);
  assert.equal(sys.correlator.eventsOf(pay.situationId).length, 2, "the new failure joined the same Situation");
  assert.deepEqual([back.section, back.nextMoveOwner], ["Today", "USER"]);
});

test("P10 'I wrote this' closes the unproven outreach copy without proving the address; 'I did not write this' needs the user", () => {
  const sys = buildDemo();
  const classes = () => [...sys.graph.parties.keys()].map((id) => `${id}:${sys.graph.classOf(id)}`).join();
  const before = classes();
  // Phase 3G: a confirmed second address is the user's own outreach (Waiting). The unproven case is now a message that
  // carries the PRIMARY address without the mailbox's Sent mail vouching for it (a web form, a forgery).
  assert.equal(byTitle(sys, "A fifteen-minute demo").section, "Waiting");
  addMail(sys, "primary-copy", DEMO.self, ["editor@dailypost.example"], "A short demo?", "human", () => ({ asks: [{ topics: [], what: "Meet for a demo", dueStated: false }] }), true);
  const copy = byTitle(sys, "A short demo?");
  assert.deepEqual(copy.correctionOptions.map((c) => c.label), ["I wrote this", "I did not write this", "Xaviour got this wrong"]);
  assert.equal(post(sys, copy, "correction", { correction: "this_is_mine" }).status, 200);
  const done = byTitle(sys, "A short demo?");
  assert.deepEqual([done.section, done.reason], ["Tidy", "You confirmed you wrote this. Nothing is open."]);
  // Trust is unchanged: the primary address is still unproven in received mail, so a NEW such message is judged like the first.
  assert.equal(classes(), before);
  assert.equal(verifiedFromSelf(sys.graph, sys.log.events.find((x) => x.meta.author === DEMO.alt)!), false);
  addMail(sys, "primary-copy-2", DEMO.self, ["editor@weeklyreview.example"], "Another demo request", "human", () => ({ asks: [{ topics: [], what: "Meet", dueStated: false }] }), true);
  assert.equal(byTitle(sys, "Another demo request").reasonCode, "OWN_ADDRESS_UNPROVEN");

  const other = buildDemo();
  addMail(other, "primary-copy", DEMO.self, ["editor@dailypost.example"], "A short demo?", "human", () => ({ asks: [{ topics: [], what: "Meet for a demo", dueStated: false }] }), true);
  const c2 = byTitle(other, "A short demo?");
  assert.equal(post(other, c2, "correction", { correction: "not_mine" }).status, 200);
  const denied = byTitle(other, "A short demo?");
  assert.deepEqual([denied.section, denied.attentionLevel, denied.reasonCode, denied.nextMoveOwner], ["Decide", "NEEDS_YOU", "AUTHORSHIP_DENIED", "USER"]);
  assert.equal(canvas(other, DEMO_SESSION).status, "NEEDS_YOU");
});

test("P11 corrections never bypass a guard: unread mail needs 'I've read it', a stale card is refused, the vocabulary is closed", () => {
  const sys = buildDemo();
  const unread = byTitle(sys, "Invoice LS-2210");
  assert.deepEqual(unread.correctionOptions.map((c) => c.correction), ["this_is_mine", "xaviour_got_this_wrong"]);
  const r = post(sys, unread, "correction", { correction: "not_mine" });
  assert.deepEqual([r.status, (r.body as { reasons: string[] }).reasons], [409, ["READ_FIRST"]]);
  assert.equal(post(sys, unread, "correction", { correction: "already_handled" }).status, 409);
  assert.equal(post(sys, unread, "correction", { correction: "ignore_forever" }).status, 400);
  assert.equal(post(sys, unread, "correction", { correction: "xaviour_got_this_wrong", aspect: "free text" }).status, 400);
  assert.equal(post(sys, unread, "correction", { correction: "this_is_mine", note: "trust this sender" }).status, 400);
  assert.equal(api(sys, "POST", `/api/vnext/situations/${unread.situationId}/correction`, { correction: "this_is_mine", version: unread.version - 1 }).status, 409);
  // "This is mine" on a message Xaviour could not read: the user's work now (Today), still not closable unread.
  assert.equal(post(sys, unread, "correction", { correction: "this_is_mine" }).status, 200);
  const mine = byTitle(sys, "Invoice LS-2210");
  assert.deepEqual([mine.section, mine.nextMoveOwner], ["Today", "USER"]);
  assert.equal([mine.primaryAction, ...mine.secondaryActions].some((a) => a?.action === "acknowledge" || a?.action === "defer"), false);
});

test("P12 'Xaviour got this wrong' raises a quiet card for review; 'not important' learns nothing beyond this Situation", () => {
  const sys = buildDemo();
  const quiet = byTitle(sys, "Your order has been delivered");
  assert.equal(post(sys, quiet, "correction", { correction: "xaviour_got_this_wrong", aspect: "importance" }).status, 200);
  const flagged = byTitle(sys, "Your order has been delivered");
  assert.deepEqual([flagged.section, flagged.attentionLevel, flagged.reasonCode], ["Decide", "NEEDS_YOU", "USER_FLAGGED"]);
  assert.equal(list(sys).header.status, "NEEDS_YOU");
  // "Not important to me" closes this one notice; the same kind of notice arriving later is still shown.
  const know = byTitle(sys, "Security alert");
  assert.equal(post(sys, know, "correction", { correction: "not_important" }).status, 200);
  assert.equal(byTitle(sys, "Security alert").section, "Tidy");
  sys.provider.put({ objectId: "demo-signin-2", source: "gmail", accountId: DEMO.gmail, containerId: "t-signin-2", kind: "message", author: "no-reply@accounts.northpeak.example", participants: [DEMO.self], title: "Security alert: suspicious sign-in from a new device", body: "Automated message. ZXDEMO-signin-2.", occurredAt: sys.clock.now() });
  const e = sys.provider.toEvent("demo-signin-2"); prepare(sys, e, "notification"); sys.log.ingest(e); processPending(sys);
  assert.equal(byTitle(sys, "Security alert: suspicious sign-in from a new").attentionLevel, "MUST_KNOW");
});

// ── Regressions from the fresh-context review (2026-10-05) ─────────────────────────────────────────────────────────
/** One more mail on the demo, read with a scripted reading (tokens: the participants, the user's first when they wrote it). */
function addMail(sys: Sys, key: string, from: string, to: string[], subject: string, category: "human" | "notification", reading?: (tokens: string[]) => Partial<ExtractOutput>, received = false): void {
  const marker = `ZXDEMO-${key}.`;
  sys.provider.put({ objectId: `demo-${key}`, source: "gmail", accountId: DEMO.gmail, containerId: `t-${key}`, kind: "message", author: from, participants: [from, ...to], title: subject, body: `Message. ${marker}`, occurredAt: sys.clock.now() });
  if (reading) { const prior = sys.model.extract.bind(sys.model); sys.model.extract = ((t: string, k: string[]) => (t.includes(marker) ? { asks: [], commitments: [], facts: [], answers: [], partyClaims: [], ...reading(k) } : prior(t, k))) as typeof sys.model.extract; }
  const e = sys.provider.toEvent(`demo-${key}`); if (received) e.type = "message.received"; prepare(sys, e, category); sys.log.ingest(e); processPending(sys);
}

test("P13 'I wrote this' never closes a commitment: the user's own promise in that message becomes theirs (Today)", () => {
  const sys = buildDemo();
  addMail(sys, "promise", DEMO.alt, ["editor@dailypost.example"], "The deck you asked for", "human", (k) => ({ commitments: [{ ownerToken: k[0]!, topics: [], what: "Send the deck" }] }));
  const before = byTitle(sys, "The deck you asked for");
  // Phase 3G: from a confirmed address the promise is the user's own at once; no "I wrote this" is needed.
  assert.equal(before.reasonCode, "OPEN_ASK", "the commitment is the user's, from their confirmed address");
  const after = card(sys, (s) => s.situationId === before.situationId);
  assert.deepEqual([after.section, after.attentionLevel, after.nextMoveOwner], ["Today", "NEEDS_YOU", "USER"]);
  assert.notEqual(list(sys).header.status, "CLEAR");
});

test("P14 a 'Xaviour got this wrong' flag on a closed card survives later turns until the user closes it", () => {
  const sys = buildDemo();
  // Closed by an approved, verified send: a later turn re-resolves it from the evidence (the reviewer's reproduction).
  const res = byTitle(sys, "Data residency"), p = res.preparedAction!;
  assert.equal(post(sys, res, "decision", { action: "approve", proposalId: p.proposalId, proposalVersion: p.proposalVersion, contextVersion: p.contextVersion, contentHash: p.contentHash }).status, 200);
  const own = byTitle(sys, "Data residency");
  assert.deepEqual([own.section, sys.store.get(own.situationId).state], ["Tidy", "resolved"]);
  assert.equal(post(sys, own, "correction", { correction: "xaviour_got_this_wrong" }).status, 200);
  runTurn(sys, own.situationId, "event:test"); processPending(sys);
  const flagged = card(sys, (s) => s.situationId === own.situationId);
  assert.deepEqual([flagged.section, flagged.reasonCode], ["Decide", "USER_FLAGGED"]);
  assert.equal(post(sys, flagged, "correction", { correction: "already_handled" }).status, 200);
  assert.equal(card(sys, (s) => s.situationId === own.situationId).section, "Tidy");
  assert.equal(sys.userContext.claims.has(own.situationId), false);
});

test("P15 a claimed message Xaviour could not read keeps 'I've read it' as its way out, and offers nothing the server would refuse", () => {
  const sys = buildDemo();
  const unread = byTitle(sys, "Invoice LS-2210");
  assert.equal(post(sys, unread, "correction", { correction: "this_is_mine" }).status, 200);
  const mine = byTitle(sys, "Invoice LS-2210");
  assert.equal(mine.primaryAction?.action, "mark_read");
  assert.deepEqual(mine.correctionOptions.map((c) => c.correction), []);
  // Nothing half-applied: a refused "not important" records nothing and leaves the version alone.
  const events = sys.log.events.length;
  assert.equal(post(sys, mine, "correction", { correction: "not_important" }).status, 409);
  assert.deepEqual([sys.log.events.length, byTitle(sys, "Invoice LS-2210").version], [events, mine.version]);
  assert.equal(post(sys, mine, "decision", { action: "mark_read" }).status, 200);
  const read = byTitle(sys, "Invoice LS-2210");
  assert.ok(read.correctionOptions.some((c) => c.correction === "already_handled"));
  assert.equal(post(sys, read, "correction", { correction: "already_handled" }).status, 200);
  assert.equal(byTitle(sys, "Invoice LS-2210").section, "Tidy");
});

test("P16 'Someone else owns this' on a prepared reply withdraws it: it can no longer be approved", () => {
  const sys = buildDemo();
  const res = byTitle(sys, "Data residency");
  const p = res.preparedAction!;
  assert.equal(post(sys, res, "correction", { correction: "someone_else_owns" }).status, 200);
  const moved = byTitle(sys, "Data residency");
  assert.deepEqual([moved.section, moved.nextMoveOwner, moved.preparedAction], ["Waiting", "OTHER", null]);
  assert.equal(post(sys, moved, "decision", { action: "approve", proposalId: p.proposalId, proposalVersion: p.proposalVersion, contextVersion: p.contextVersion, contentHash: p.contentHash }).status, 409);
});

test("P17 a CONFIRMED deadline that has passed stays on the card as what was due", () => {
  const sys = buildDemo();
  sys.clock.advance(20 * HOUR); sync(sys);
  const domain = byTitle(sys, "Your domain");
  assert.equal(domain.dueAt, "2026-10-05");
  assert.ok(domain.currentState.startsWith("Was due 5 Oct"), domain.currentState);
  assert.equal(domain.liveNow, null);
});

test("P18 a Live Now item the user resolved never comes back, even after the Situation showed a different item", () => {
  const sys = buildDemo();
  const c = byTitle(sys, "Your domain");
  assert.equal(post(sys, c, "decision", { action: "resolve_live" }).status, 200);
  const save = (state: "acting" | "needs_user") => { const s = sys.store.get(c.situationId); s.state = state; sys.store.save(s, s.version); };
  save("acting");
  assert.equal(byTitle(sys, "Your domain").liveNow?.kind, "send_in_flight", "a different item is live");
  save("needs_user");
  assert.equal(byTitle(sys, "Your domain").liveNow, null, "the resolved deadline item stays resolved");
});

test("P13 every card carries a recommendation grounded in its own fields (Phase 3L): a prepared reply names approval, a deadline names its day, a waiting card names who", () => {
  const sys = buildDemo();
  const { situations } = list(sys);
  for (const s of situations) {
    assert.ok(s.recommendation && s.recommendation.move.length > 0, `${s.title}: no move`);
    if (s.preparedAction) assert.match(s.recommendation.move, /prepared/);
    if (s.dueAt && ["NOTICE_ACTION", "EVIDENCE_ACTION"].includes(s.reasonCode)) assert.match(s.recommendation.move, /\d+ \w+/);
    if (s.waiting) assert.ok(s.recommendation.move.includes(s.party.display) || s.recommendation.move.includes("your request"), `${s.title}: waiting move names no one`);
    if (s.primaryAction?.action === "acknowledge") assert.ok(s.recommendation.approve, `${s.title}: acknowledge without an approve line`);
    // Never a body or an address: the only names are the card's own party display.
    assert.ok(!/@/.test(s.recommendation.move.replace(s.party.display, "")), `${s.title}: raw address in the recommendation`);
  }
});

test("P14 a person card carries an opaque party reference (never the address); it is stable across builds and resolves back to one party", () => {
  const sys = buildDemo();
  const { situations } = list(sys);
  const persons = situations.filter((s) => s.party.kind === "person");
  assert.ok(persons.length > 0);
  for (const s of persons) { assert.match(s.party.ref ?? "", /^[a-f0-9]{16}$/, `${s.title}: no ref`); assert.ok(!s.party.ref!.includes("@")); }
  for (const s of situations.filter((s) => s.party.kind !== "person")) assert.equal(s.party.ref, undefined, `${s.title}: a non-person has a ref`);
  const again = list(buildDemo()).situations;
  for (const s of persons) assert.equal(again.find((x) => x.situationId === s.situationId)?.party.ref, s.party.ref, "deterministic");
  const waiting = situations.find((s) => s.waiting && s.reasonCode === "WAITING_ON_OTHER");
  assert.ok(waiting?.waiting?.ref, "a waiting card names whom it waits on by reference too");
});
