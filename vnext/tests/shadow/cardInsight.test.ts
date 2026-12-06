/**
 * Release 100, Focus insight (apps/web/server/vnext/cardInsight.ts): the model's paragraph, story and options for one
 * card, validated, grounded, pseudonymised and cached; the deterministic page link; the two-phase split around the
 * user lock. Every name, address and date is invented; the Gmail read, the authentication header, the calendar, the
 * journal and the model are scripted, so nothing leaves the test.
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { cardInsight, clearInsightCache, fromAuthenticated, groundedIn, insightOptionFor, insightSnapshot, pageLink, runInsight, type InsightDeps } from "../../../apps/web/server/vnext/cardInsight.ts";
import { ReconnectRequiredError } from "../../../apps/web/server/vault/index.ts";
import { ModelBudget, type ModelCall } from "../../src/shadow/modelRouter.ts";
import { setState } from "../../src/decisionApi.ts";
import { arrive, build, OBJECTS, SELF } from "../fixture.ts";

const USER = { tenantId: "t-syn", userId: "u-sam" } as never;
const MAYA = "maya.chen@stripe.example";
const NOW = Date.parse("2026-11-16T09:00:00Z");
const AUTH_OK = "mx.google.com; dkim=pass header.i=@stripe.example header.s=s1; spf=pass (google.com: domain of bounce@stripe.example designates 192.0.2.1 as permitted sender) smtp.mailfrom=bounce@stripe.example; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=stripe.example";
type B = { tier: string; kindOfThing: string; stakes: string; timelyKind: string; timelyMoment: string | null; action?: string; deadline?: string | null; consequence?: string; settles?: string };
const INVITE: B = { tier: "needs_owner", kindOfThing: "message_from_a_person", stakes: "ordinary", timelyKind: "event", timelyMoment: "2026-11-17T15:00", action: "respond_or_act", deadline: null, consequence: "a_person_is_waiting", settles: "no" };
const PROMO: B = { tier: "ignore", kindOfThing: "marketing", stakes: "low", timelyKind: "none", timelyMoment: null, action: "none" };

function world() {
  const sys = build();
  arrive(sys, ["m1"].map((k) => OBJECTS[k]!));
  const add = (id: string, author: string, title: string, at: string, thread = `th-${id}`) => {
    sys.graph.add(author === MAYA ? "Maya Chen" : author, author === MAYA ? "person" : "org", [author], author === MAYA ? "unknown_external" : "automated", "deterministic");
    arrive(sys, [{ ...OBJECTS.m1!, objectId: id, containerId: thread, author, participants: [author, SELF], title, body: "unused", occurredAt: at }]);
    return sys.log.byObject(id)!.id;
  };
  return { sys, add };
}
const loadedOf = (sys: ReturnType<typeof build>) => ({ sys, session: sys.session }) as never;
/** The interview card every test starts from. */
function invite() {
  const { sys, add } = world();
  const ev = add("inv", MAYA, "Interview invitation", "2026-09-30T09:00:00Z");
  sys.brief = new Map([[ev, INVITE as never]]);
  return { sys, add, id: sys.correlator.situationOf(ev)! };
}

const BODY = "Hi Sam,\n\nWould Tuesday 17 November at 15:00 or Wednesday 18 November at 11:00 work for a first interview? We would meet by Zoom. Details: https://stripe.example/careers/interview?utm_source=mail&slot=7\n\nBest,\nMaya Chen";
const message = (over: Record<string, unknown> = {}) => ({
  id: "inv", threadId: "th-inv", from: { name: "Maya Chen", email: MAYA }, to: [SELF], cc: [], subject: "Interview invitation", snippet: "", bodyText: BODY, html: null,
  receivedAt: "2026-09-30T09:00:00.000Z", labelIds: [], hasListUnsubscribe: false, isFromNoReply: false, isSentByMe: false, ...over,
});
type Cal = { id: string; title: string; start: string; end: string; allDay: boolean; location: string; attendeeCount: number; description: string };
const LUNCH: Cal = { id: "c1", title: "Lunch with Maya Chen", start: "2026-11-17T12:30:00Z", end: "2026-11-17T13:30:00Z", allDay: false, location: "", attendeeCount: 2, description: "secret agenda" };

/** Scripted Gmail, auth header, calendar, journal and model; `reply` builds the model's answer from what it was sent. */
function depsWith(reply: (call: ModelCall) => string | Promise<string>, opts: { cap?: number; msg?: Record<string, unknown>; gmail?: () => never; auth?: string; cal?: Cal[]; deadlineMs?: number } = {}) {
  const calls: ModelCall[] = [], spend: { outcome: string; purpose: string; modelClass: string }[] = [], reads = { gmail: 0, calendar: [] as number[] };
  const state = { cal: opts.cal ?? [LUNCH] };
  const deps: InsightDeps = {
    message: async () => { reads.gmail++; if (opts.gmail) opts.gmail(); return { email: SELF, message: message(opts.msg) as never }; },
    auth: async () => opts.auth ?? AUTH_OK,
    calendar: async (_u, _a, offset) => { reads.calendar.push(offset); return state.cal as never; },
    history: async () => [],
    wiring: {
      model: async () => ({
        backend: { modelIdFor: () => "eu.anthropic.claude-sonnet-4-6", complete: async (c: ModelCall) => { calls.push(c); return { text: await reply(c), inputTokens: 900, outputTokens: 120, latencyMs: 5, modelId: "eu.anthropic.claude-sonnet-4-6" }; } },
        budget: new ModelBudget({ dailyCapUsd: opts.cap ?? 1, spentTodayUsd: 0 }),
      }),
      recordSpend: async (_u, rows) => { spend.push(...rows); },
    },
    now: () => NOW,
    ...(opts.deadlineMs ? { deadlineMs: opts.deadlineMs } : {}),
  };
  return { deps, calls, spend, reads, state };
}
const senderToken = (c: ModelCall) => /The newest email, from (PERSON_\d+)/.exec(c.user)?.[1] ?? "PERSON_0";
const firstStamp = (c: ModelCall) => /\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]/.exec(c.user)?.[1] ?? null;
const good = (c: ModelCall) => JSON.stringify({
  know: `${senderToken(c)} offered Tuesday at 15:00 or Wednesday at 11:00, by Zoom. You are free for both.`,
  story: [{ at: firstStamp(c), text: `${senderToken(c)} invited you to a first interview.`, x: false }, { at: "2030-01-01T00:00:00Z", text: "I checked both times against your calendar.", x: true }],
  options: [{ label: "Wednesday instead", instruction: "Change the reply to accept Wednesday 18 November at 11:00 instead." }],
});
type Body = { know: string; story: { at: string | null; text: string; x: boolean }[]; options: { label: string; instruction: string }[]; link: { label: string; url: string } | null };

beforeEach(() => clearInsightCache());

test("insight: valid output passes through with names restored, pseudonymised on the way in, and cached", async () => {
  const { sys, id } = invite();
  const { deps, calls, spend, reads } = depsWith(good);
  const r = await cardInsight(USER, loadedOf(sys), id, deps);
  assert.equal(r.status, 200);
  const b = r.body as Body;
  assert.equal(b.know, "Maya Chen offered Tuesday at 15:00 or Wednesday at 11:00, by Zoom. You are free for both.");
  assert.equal(b.story.length, 2);
  assert.match(b.story[0]!.at ?? "", /^2026-09-30T09:00/, "a timestamp the model was given is kept");
  assert.equal(b.story[1]!.at, null, "a timestamp the model made up is dropped");
  assert.equal(b.story[1]!.x, true);
  assert.equal(b.options[0]!.label, "Wednesday instead");
  assert.deepEqual(b.link, { label: "Open stripe.example", url: "https://stripe.example/careers/interview?slot=7" }, "same domain, authenticated From, tracking parameters gone");
  assert.deepEqual(reads.calendar, [1], "the card's own day: tomorrow");
  const sent = calls[0]!;
  assert.equal(sent.modelClass, "strong"); assert.equal(sent.purpose, "brief.insight");
  for (const leak of ["Maya", "Chen", MAYA, "Sam", SELF, "https://", "stripe.example", "secret agenda", "Lunch"]) assert.ok(!sent.user.includes(leak), `the model never sees ${leak}`);
  assert.match(sent.user, /- busy 12:30–13:30/, "the calendar is busy time ranges only (finding 9)");
  assert.deepEqual(spend.map((s) => [s.purpose, s.modelClass, s.outcome]), [["brief.insight", "strong", "ok"]]);
  assert.equal(insightOptionFor(USER, id, 0, NOW), "Change the reply to accept Wednesday 18 November at 11:00 instead.", "the options are kept for /rewrite");
  assert.equal(insightOptionFor(USER, id, 1, NOW), null);
  const again = await cardInsight(USER, loadedOf(sys), id, deps);
  assert.deepEqual(again.body, r.body);
  assert.equal(calls.length, 1, "reopening the card costs nothing");
  assert.equal(reads.gmail, 1, "and reads no mail");
  assert.deepEqual(reads.calendar, [1, 1], "only the day's busy times are checked again");
});

test("insight (finding 2): the snapshot under the lock reads nothing outside; the slow part runs after, under one deadline", async () => {
  const { sys, id } = invite();
  const { deps, calls, reads } = depsWith(good);
  const job = await insightSnapshot(USER, loadedOf(sys), id, deps);
  assert.ok(!("status" in job), "a job, not an answer");
  assert.equal(reads.gmail, 0); assert.deepEqual(reads.calendar, []); assert.equal(calls.length, 0);
  // runInsight takes no system at all: the job is plain data, so the lock can be released before it runs.
  assert.equal((await runInsight(USER, job, deps)).status, 200);
  clearInsightCache();
  // Nearly no time left: no paid call is started at all (re-check of finding 2), and the page gets {none}.
  const late = depsWith(() => new Promise<string>(() => {}), { deadlineMs: 60 });
  const early = invite();
  assert.deepEqual((await cardInsight(USER, loadedOf(early.sys), early.id, late.deps)).body, { none: true });
  assert.equal(late.spend.length, 0, "never a paid call the page has stopped waiting for");
  const slow = depsWith(() => new Promise<string>(() => {}), { deadlineMs: 1800 });
  const t0 = Date.now(), w = invite();
  assert.deepEqual((await cardInsight(USER, loadedOf(w.sys), w.id, slow.deps)).body, { none: true });
  assert.ok(Date.now() - t0 < 4_000, "a hung model answers {none} at the deadline");
  assert.equal(slow.spend.at(-1)?.outcome, "failed");
});

test("insight (release 101): cross-source facts reach the model; a card with no day of its own reads today's calendar", async () => {
  const { sys, add } = world();
  const ev = add("inv", MAYA, "Interview invitation", "2026-09-30T09:00:00Z");
  const earlier = add("app", MAYA, "Application received", "2026-09-20T09:00:00Z");
  const conf = add("conf", "no-reply@stripe.example", "Interview confirmed", "2026-10-01T09:00:00Z");
  sys.brief = new Map([[ev, { ...INVITE, timelyKind: "none", timelyMoment: null } as never], [earlier, { ...INVITE, action: "none" } as never], [conf, { ...INVITE, action: "none" } as never]]);
  const id = sys.correlator.situationOf(ev)!;
  const { deps, calls, reads } = depsWith(good);
  assert.equal((await cardInsight(USER, loadedOf(sys), id, deps)).status, 200);
  assert.deepEqual(reads.calendar, [0], "no day of its own: today");
  const sent = calls[0]!.user;
  assert.match(sent, /Your busy times today,/);
  assert.match(sent, /Other matters with the same sender or organisation[^]*"Application received" · still open/);
  assert.match(sent, /A later email from the same organisation already arrived[^]*"Interview confirmed"/);
  assert.match(calls[0]!.system, /Connect the facts instead of restating the email/);
  for (const leak of ["Maya", MAYA, "stripe.example", "Lunch"]) assert.ok(!sent.includes(leak), `the model never sees ${leak}`);
  // Review of 101: another card closing asks again (the cross-source facts are in the key) …
  await cardInsight(USER, loadedOf(sys), id, deps);
  assert.equal(calls.length, 1, "unchanged: cached");
  setState(sys, sys.correlator.situationOf(earlier)!, (s) => { s.state = "resolved"; });
  await cardInsight(USER, loadedOf(sys), id, deps);
  assert.equal(calls.length, 2, "a related card closed: asked again");
  assert.match(calls[1]!.user, /"Application received" · closed/);
  // … and a calendar that cannot be read still gives an answer, with no busy times.
  clearInsightCache();
  const broken = depsWith(good); broken.deps.calendar = async () => { throw new Error("calendar 500"); };
  assert.equal((await cardInsight(USER, loadedOf(sys), id, broken.deps)).status, 200);
  assert.match(broken.calls[0]!.user, /The calendar could not be read/);
});

test("insight (finding 4): a new card version or changed busy times ask again", async () => {
  const { sys, id } = invite();
  const { deps, calls, state } = depsWith(good);
  await cardInsight(USER, loadedOf(sys), id, deps);
  state.cal = [LUNCH, { ...LUNCH, id: "c2", start: "2026-11-17T15:00:00Z", end: "2026-11-17T16:00:00Z" }];
  await cardInsight(USER, loadedOf(sys), id, deps);
  assert.equal(calls.length, 2, "a meeting booked into the slot invalidates 'free for both'");
  assert.match(calls[1]!.user, /busy 15:00–16:00/);
  await cardInsight(USER, loadedOf(sys), id, deps);
  assert.equal(calls.length, 2, "unchanged again: cached");
  sys.store.setVersion(id, sys.store.get(id).version + 1);
  await cardInsight(USER, loadedOf(sys), id, deps);
  assert.equal(calls.length, 3, "the card's version is part of the key");
});

test("insight: URLs, domains, phones and addresses in the model's answer never reach the page; a failure is not cached", async () => {
  const { sys, id } = invite();
  const bad = depsWith(() => JSON.stringify({ know: "Book here: https://evil.example/pay", story: [], options: [] }));
  assert.deepEqual((await cardInsight(USER, loadedOf(sys), id, bad.deps)).body, { none: true });
  assert.equal(insightOptionFor(USER, id, 0, NOW), null, "after a none there is no option to apply");
  await cardInsight(USER, loadedOf(sys), id, bad.deps);
  assert.equal(bad.calls.length, 2, "a failure is asked again next time");
  for (const know of ["Log in at acme-verify.com/account to keep your account open.", "Call them on 1800 555 0199 today.", "Your reference is 48213."]) {
    clearInsightCache();
    assert.deepEqual((await cardInsight(USER, loadedOf(sys), id, depsWith(() => JSON.stringify({ know, story: [], options: [] })).deps)).body, { none: true }, `refused (finding 7): ${know}`);
  }
  clearInsightCache();
  const mixed = depsWith((c) => JSON.stringify({
    know: `${senderToken(c)} asked for a time.`,
    story: [{ at: null, text: "She wrote from maya@elsewhere.example.", x: false }, { at: null, text: "She asked for a time.", x: false }, { at: null, text: "Details are on stripe-careers.example.", x: false }],
    options: [{ label: "Go to www.x.example", instruction: "Change the reply." }, { label: "Wednesday", instruction: "Change the reply to accept Wednesday instead." }],
  }));
  const b = (await cardInsight(USER, loadedOf(sys), id, mixed.deps)).body as Body;
  assert.deepEqual(b.story.map((s) => s.text), ["She asked for a time."]);
  assert.deepEqual(b.options.map((o) => o.label), ["Wednesday"]);
  clearInsightCache();
  const prose = depsWith(() => "Here is what I think: she wants Tuesday.");
  assert.deepEqual((await cardInsight(USER, loadedOf(sys), id, prose.deps)).body, { none: true }, "no JSON, no insight");
  clearInsightCache();
  const long = depsWith(() => JSON.stringify({ know: "x".repeat(400), story: [], options: [] }));
  assert.deepEqual((await cardInsight(USER, loadedOf(sys), id, long.deps)).body, { none: true });
});

test("insight (finding 7): bare domains in the email are masked before the model", async () => {
  const { sys, id } = invite();
  const { deps, calls } = depsWith(good, { msg: { bodyText: "Please log in at acme-verify.com/account or visit portal.acme-verify.co.uk today." } });
  await cardInsight(USER, loadedOf(sys), id, deps);
  assert.ok(!/acme-verify/.test(calls[0]!.user), "the domain never reaches the model");
  assert.match(calls[0]!.user, /log in at \[link\] or visit \[link\] today/);
});

test("insight (finding 8): an invented time, date, weekday or amount is dropped; the paragraph with one is none", async () => {
  const { sys, id } = invite();
  const said = groundedIn("Would Tuesday 17 November at 15:00 or 3pm work? Fee [NUM]. Your busy times: - busy 12:30–13:30");
  assert.equal(said("Tuesday at 15:00 works, or 3 pm."), true);
  assert.equal(said("Tuesday 17 November at 15:00."), true);
  assert.equal(said("You are busy 12:30 to 13:30."), true);
  assert.equal(said("Friday at 15:00."), false, "a weekday the source never named");
  assert.equal(said("Tuesday at 17:00."), false, "a time the source never named");
  assert.equal(said("Tuesday 18 November."), false, "a date the source never named");
  assert.equal(said("You owe 250 euro."), false, "an amount the source masked");
  clearInsightCache();
  const invented = depsWith((c) => JSON.stringify({ know: `${senderToken(c)} wants 250 euro by Friday at 17:00.`, story: [], options: [] }));
  assert.deepEqual((await cardInsight(USER, loadedOf(sys), id, invented.deps)).body, { none: true });
  clearInsightCache();
  const partly = depsWith((c) => JSON.stringify({
    know: `${senderToken(c)} offered Tuesday at 15:00 or Wednesday at 11:00.`,
    story: [{ at: null, text: "She invited you on 30 Sept.", x: false }, { at: null, text: "She sent a 3 page brief.", x: false }],
    options: [{ label: "Thursday", instruction: "Change the reply to accept Thursday 19 November at 10:00 instead." }, { label: "Wednesday", instruction: "Change the reply to accept Wednesday 18 November at 11:00 instead." }],
  }));
  const b = (await cardInsight(USER, loadedOf(sys), id, partly.deps)).body as Body;
  assert.deepEqual(b.story.map((s) => s.text), ["She invited you on 30 Sept."], "the thread line's own date is grounded; '3' is not");
  assert.deepEqual(b.options.map((o) => o.label), ["Wednesday"], "an option for a slot the email never offered is dropped");
});

test("insight: marketing is left out of the story, and a marketing card gets no insight at all", async () => {
  const { sys, add } = world();
  const promo = add("promo", "offers@stripe.example", "50% off Stripe Atlas this week", "2026-09-29T09:00:00Z", "th-shared");
  const ev = add("inv", MAYA, "Interview invitation", "2026-09-30T09:00:00Z", "th-shared");
  sys.brief = new Map([[promo, PROMO as never], [ev, INVITE as never]]);
  const id = sys.correlator.situationOf(ev)!;
  const { deps, calls } = depsWith(good);
  await cardInsight(USER, loadedOf(sys), id, deps);
  assert.equal(calls.length, 1);
  assert.ok(!calls[0]!.user.includes("Atlas"), "the marketing message is not part of the story");
  const own = sys.correlator.situationOf(add("solo", "offers@shop.example", "Weekend sale", "2026-09-30T10:00:00Z"))!;
  sys.brief.set(sys.log.byObject("solo")!.id, PROMO as never);
  assert.deepEqual((await cardInsight(USER, loadedOf(sys), own, deps)).body, { none: true });
  assert.equal(calls.length, 1, "no model call for marketing");
});

test("link (findings 3, 6): only an https page on the sender's exact registrable domain, never tracking, redirects or a brand lookalike", () => {
  const html = `<a href="http://www.ryanair.com/plain">x</a><a href="https://evil.example/ryanair">x</a><a href="https://click.ryanair.com/abc">x</a>
    <a href="https://www.ryanair.com/unsubscribe?u=1">x</a><img src="https://www.ryanair.com/logo.png"><a href="https://www.ryanair.com/ie/en/trip/manage?utm_source=mail&amp;pnr=X12ABC">Manage</a>`;
  assert.deepEqual(pageLink("itinerary@ryanair.com", html, ""), { label: "Open ryanair.com", url: "https://www.ryanair.com/ie/en/trip/manage?pnr=X12ABC" }, "a subdomain of the sender's own domain");
  assert.equal(pageLink("no-reply@service.ryanairemail.com", html, ""), null, "a different registrable domain is never matched by brand");
  assert.equal(pageLink("friend@yahoo.com", `<a href="https://mail.yahoo.com/x">x</a>`, ""), null, "a shared mail provider is no organisation");
  assert.equal(pageLink("billing@shop.example", "", "Pay at https://pay.other.example/now or visit https://shop.example/preferences"), null);
  assert.deepEqual(pageLink("billing@shop.example", null, "Your invoice: https://shop.example/invoices/7."), { label: "Open shop.example", url: "https://shop.example/invoices/7" });
  for (const url of ["https://acme.support/pay", "https://acmeinfo.com/pay", "https://login.acme.ru/pay", "https://acme.com.evil.example/pay"]) assert.equal(pageLink("billing@acme.com", null, `Pay at ${url}`), null, `no cross-TLD or lookalike: ${url}`);
  assert.equal(pageLink("billing@acme.com", null, "Pay at https://www.acme.com/go?url=https://evil.example/x"), null, "an open redirect carrying another URL");
  assert.equal(pageLink("billing@acme.com", null, "Pay at https://www.acme.com/go?next=https%3A%2F%2Fevil.example"), null, "the same, encoded");
  assert.equal(pageLink("billing@shop.co.uk", null, "See https://other.co.uk/x"), null, "a two-level suffix is not a shared organisation");
  assert.deepEqual(pageLink("billing@shop.co.uk", null, "See https://my.shop.co.uk/x"), { label: "Open my.shop.co.uk", url: "https://my.shop.co.uk/x" });
});

test("link (findings 3, 6): offered only when Gmail's Authentication-Results proves the From domain", async () => {
  assert.equal(fromAuthenticated(AUTH_OK, MAYA), true);
  assert.equal(fromAuthenticated("mx.google.com; dkim=pass header.d=mail.stripe.example; spf=softfail; dmarc=none", MAYA), true, "aligned DKIM");
  assert.equal(fromAuthenticated("mx.google.com; spf=pass smtp.mailfrom=bounce@em.stripe.example; dmarc=fail header.from=stripe.example", MAYA), true, "aligned SPF");
  assert.equal(fromAuthenticated("mx.google.com; dkim=pass header.i=@sendgrid.example; spf=pass smtp.mailfrom=x@sendgrid.example; dmarc=fail header.from=stripe.example", MAYA), false, "a pass for another domain proves nothing");
  assert.equal(fromAuthenticated("evil.example; dmarc=pass header.from=stripe.example", MAYA), false, "only Gmail's own verdict counts");
  assert.equal(fromAuthenticated("", MAYA), false);
  assert.equal(pageLink(MAYA, null, BODY, ""), null, "no authentication result, no link");
  const { sys, id } = invite();
  const spoofed = depsWith(good, { auth: "mx.google.com; spf=fail smtp.mailfrom=x@evil.example; dmarc=fail (p=NONE) header.from=stripe.example" });
  const b = (await cardInsight(USER, loadedOf(sys), id, spoofed.deps)).body as Body;
  assert.equal(b.link, null, "a spoofed From gets the paragraph but never a button");
  assert.ok(b.know.length > 0);
});

test("insight: budget refusal, a missing card and a lost Google connection", async () => {
  const { sys, id } = invite();
  const broke = depsWith(good, { cap: 0 });
  assert.deepEqual((await cardInsight(USER, loadedOf(sys), id, broke.deps)).body, { none: true });
  assert.equal(broke.calls.length, 0, "the model is never called over budget");
  assert.match(broke.spend[0]!.outcome, /^refused:/);
  assert.equal((await cardInsight(USER, loadedOf(sys), "sit-999999", broke.deps)).status, 404);
  const gone = depsWith(good, { gmail: () => { throw new ReconnectRequiredError("acc-gmail"); } });
  assert.deepEqual(await cardInsight(USER, loadedOf(sys), id, gone.deps), { status: 409, body: { error: "Not connected", reconnectRequired: true } });
  const failing = depsWith(() => { throw new Error("boom"); });
  assert.deepEqual((await cardInsight(USER, loadedOf(sys), id, failing.deps)).body, { none: true }, "a model failure is a calm none");
  assert.equal(failing.spend.at(-1)!.outcome, "failed");
});

test("grounding: weekdays are whole names or abbreviations; 'wedding' or 'friend' never allow a day", async () => {
  const { groundedIn, registrable } = await import("../../../apps/web/server/vnext/cardInsight.ts");
  const g = groundedIn("Thanks friend, see you at the wedding in the sunny month.");
  assert.equal(g("Reply by Friday"), false);
  assert.equal(g("Accept Wed"), false, "an abbreviated invented day is checked too");
  const h = groundedIn("Can we meet Wednesday or Thurs.?");
  assert.equal(h("Wednesday works"), true);
  assert.equal(h("Thursday works"), true);
  assert.equal(h("Friday works"), false);
  assert.equal(registrable("evil.me.uk"), "", "a shared suffix proves nothing about the sender");
  assert.equal(registrable("x.github.io"), "");
  assert.equal(registrable("www.ryanair.com"), "ryanair.com");
});
