/**
 * Release 99 (owner-approved v12 plan, 16 Nov 2026): organisation aliasing, cross-card "likely settled", the story's
 * related cards, the suggested reply's target, the card's calendar day, follow-ups to organisations, and names.
 * Every name and number is invented; Gmail and the engine's write path are scripted.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanName, replyDraft } from "../../../apps/web/server/vnext/briefActions.ts";
import { followUpOf } from "../../../apps/web/server/vnext/briefPeople.ts";
import { dayOffsetFor, relatedCards, replyTarget } from "../../../apps/web/server/vnext/briefStory.ts";
import { likelySettledBy, orgAlias } from "../../src/brief/likelySettled.ts";
import { projectSituation } from "../../src/clientProjection.ts";
import { arrive, build, OBJECTS, SCENARIO, SESSION } from "../fixture.ts";

const USER = { tenantId: "t-syn", userId: "u-sam" } as never;
type B = { tier: string; kindOfThing: string; stakes: string; timelyKind: string; timelyMoment: string | null; action?: string; deadline?: string | null; consequence?: string; settles?: string };
function world() {
  const sys = build(); arrive(sys, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean));
  const add = (id: string, author: string, title: string, at: string) => { sys.graph.add(author, "org", [author], "automated", "deterministic"); arrive(sys, [{ ...OBJECTS.m1!, objectId: id, containerId: `th-${id}`, author, participants: [author], title, body: "unused", occurredAt: at }]); return sys.log.byObject(id)!.id; };
  return { sys, add };
}
const PAY: B = { tier: "needs_owner", kindOfThing: "payment_or_invoice", stakes: "high", timelyKind: "none", timelyMoment: null, action: "pay", deadline: null, consequence: "service_or_access_loss", settles: "no" };
const TRIP: B = { tier: "worth_knowing", kindOfThing: "booking_or_travel", stakes: "ordinary", timelyKind: "none", timelyMoment: null, action: "none", deadline: null, consequence: "none", settles: "no" };

test("organisation alias: mail-sending hosts and sister domains are one organisation", () => {
  assert.equal(orgAlias("no-reply@service.ryanairemail.com"), "ryanair");
  assert.equal(orgAlias("Itinerary@ryanair.com"), "ryanair");
  assert.equal(orgAlias("billing@mail.shop.co.uk"), "shop");
  assert.notEqual(orgAlias("a@notryanair.com"), "ryanair");
  assert.equal(orgAlias("x@email.apple.com"), "apple");
  assert.equal(orgAlias("friend@yahoo.com"), "", "a shared mail provider is no organisation");
  assert.equal(orgAlias("someone@outlook.com"), "");
});

test("likely settled: a later confirmation from the same organisation, in another thread, is named; never the reverse", () => {
  const { sys, add } = world();
  const rem = add("ry", "no-reply@service.ryanairemail.com", "Reminder: your balance is due", "2026-11-07T09:00:00Z");
  const it = add("it", "Itinerary@ryanair.com", "Your travel itinerary X12ABC", "2026-11-10T09:00:00Z");
  sys.brief = new Map([[rem, PAY as never], [it, TRIP as never]]);
  const remSit = sys.correlator.situationOf(rem)!, itSit = sys.correlator.situationOf(it)!;
  assert.notEqual(remSit, itSit, "two cards, as in production");
  const l = likelySettledBy(sys, remSit);
  assert.equal(l?.eventId, it);
  assert.equal(likelySettledBy(sys, itSit), null, "the itinerary itself asks nothing");
  assert.match(projectSituation(sys, SESSION, remSit)!.brief!.likely!.title, /itinerary/i);
});

test("likely settled: a later reminder, an earlier confirmation, or another company never counts", () => {
  const { sys, add } = world();
  const rem = add("ry", "no-reply@service.ryanairemail.com", "Reminder: your balance is due", "2026-11-07T09:00:00Z");
  const again = add("ry2", "no-reply@ryanair.com", "Final notice: your balance is overdue", "2026-11-09T09:00:00Z");
  const before = add("it0", "Itinerary@ryanair.com", "Your travel itinerary", "2026-11-01T09:00:00Z");
  const other = add("ez", "no-reply@easyjet.com", "Booking confirmed", "2026-11-10T09:00:00Z");
  const ask = add("ry3", "no-reply@ryanair.com", "Please confirm your email address", "2026-11-10T09:00:00Z");
  const parcel = add("ry4", "no-reply@ryanair.com", "Your parcel is on its way", "2026-11-11T09:00:00Z");
  sys.brief = new Map([[rem, PAY as never], [again, { ...PAY } as never], [before, TRIP as never], [other, TRIP as never], [ask, { ...TRIP, kindOfThing: "identity_or_verification", action: "respond_or_act" } as never], [parcel, { ...TRIP, kindOfThing: "delivery" } as never]]);
  assert.equal(likelySettledBy(sys, sys.correlator.situationOf(rem)!), null, "a reminder, an earlier trip, another company, a request to confirm, a parcel");
  const { sys: g, add: gAdd } = world();
  const a = gAdd("fa", "friend.a@yahoo.com", "Can you send the deposit?", "2026-11-07T09:00:00Z");
  const b = gAdd("fb", "friend.b@yahoo.com", "Payment received, thanks", "2026-11-08T09:00:00Z");
  g.brief = new Map([[a, { ...PAY, kindOfThing: "message_from_a_person", action: "respond_or_act" } as never], [b, TRIP as never]]);
  assert.equal(likelySettledBy(g, g.correlator.situationOf(a)!), null, "two people at yahoo.com are not one organisation");
});

test("likely settled (release 101): the real Ryanair subjects link however the reminder was read; the topic must match", () => {
  const REM = "Reminder: the balance of your booking is due to be paid soon.", IT = "Ryanair Travel Itinerary";
  for (const reading of [PAY, { ...PAY, action: "verify_or_decide" }, { ...PAY, kindOfThing: "booking_or_travel" }, null]) {
    const { sys, add } = world();
    const rem = add("ry", "service@service.ryanairemail.com", REM, "2026-11-07T10:08:08Z");
    const it = add("it", "Itinerary@ryanair.com", IT, "2026-11-10T23:23:48Z");
    const other = add("x", "billing@shop.example", "Your order", "2026-11-01T09:00:00Z");   // some reading exists in the system
    sys.brief = new Map([...(reading ? [[rem, reading]] : []), [it, TRIP], [other, TRIP]] as never);
    assert.equal(likelySettledBy(sys, sys.correlator.situationOf(rem)!)?.eventId, it, `reminder read as ${reading ? `${reading.kindOfThing}/${reading.action}` : "nothing yet"}`);
  }
  // A fresh reminder AFTER the itinerary means it is still open (review of 101): nothing is suggested.
  const { sys, add } = world();
  const rem = add("ry", "service@service.ryanairemail.com", REM, "2026-11-07T10:08:08Z");
  const it = add("it", "Itinerary@ryanair.com", IT, "2026-11-10T23:23:48Z");
  arrive(sys, [{ ...OBJECTS.m1!, objectId: "ry-again", containerId: "th-ry", author: "service@service.ryanairemail.com", participants: ["service@service.ryanairemail.com"], title: REM, body: "unused", occurredAt: "2026-11-12T10:00:00Z" }]);
  const again = sys.log.byObject("ry-again")!.id;
  assert.equal(sys.correlator.situationOf(again), sys.correlator.situationOf(rem), "the repeat lands in the reminder's card");
  sys.brief = new Map([[rem, PAY], [it, TRIP], [again, PAY]] as never);
  assert.equal(likelySettledBy(sys, sys.correlator.situationOf(rem)!), null, "a reminder after the itinerary: still open");
  sys.brief = new Map([[rem, PAY], [it, TRIP]] as never);
  assert.equal(likelySettledBy(sys, sys.correlator.situationOf(rem)!)?.eventId, it, "an unread repeat changes nothing");
  // October's bill, October's receipt, then November's bill in one card: only November's is open, and no receipt follows it.
  const b = world();
  const mk = (id: string, title: string, at: string) => { b.sys.graph.add("billing@power.example", "org", ["billing@power.example"], "automated", "deterministic"); arrive(b.sys, [{ ...OBJECTS.m1!, objectId: id, containerId: "th-power", author: "billing@power.example", participants: ["billing@power.example"], title, body: "unused", occurredAt: at }]); return b.sys.log.byObject(id)!.id; };
  const oct = mk("p1", "Your October bill", "2026-10-01T09:00:00Z"), paid = mk("p2", "Payment received, thank you", "2026-10-05T09:00:00Z"), nov = mk("p3", "Your November bill", "2026-11-01T09:00:00Z");
  b.sys.brief = new Map([[oct, PAY], [paid, { ...TRIP, kindOfThing: "payment_or_invoice" }], [nov, PAY]] as never);
  assert.equal(likelySettledBy(b.sys, b.sys.correlator.situationOf(nov)!), null, "last month's receipt never settles this month's bill");
  // A statement asking for its balance (a document read as "pay") is settled by a later receipt.
  const s = world();
  const st = s.add("st", "cards@bank.example", "Your statement is ready", "2026-11-01T09:00:00Z");
  const rc = s.add("rc", "cards@bank.example", "Payment received", "2026-11-04T09:00:00Z");
  s.sys.brief = new Map([[st, { ...PAY, kindOfThing: "statement_or_document" }], [rc, { ...TRIP, kindOfThing: "payment_or_invoice" }]] as never);
  assert.equal(likelySettledBy(s.sys, s.sys.correlator.situationOf(st)!)?.eventId, rc);
  // Interview vs account verification at sister domains: both "amazon", never paired, in either direction.
  const w = world();
  const dev = w.add("dev", "no-reply@developer.amazon.com", "Verify your Amazon Developer account", "2026-11-05T09:00:00Z");
  const aws = w.add("aws", "recruiting@aws.amazon.com", "Your interview is confirmed", "2026-11-06T09:00:00Z");
  w.sys.brief = new Map([[dev, { ...PAY, kindOfThing: "identity_or_verification", action: "respond_or_act" }], [aws, { ...TRIP, kindOfThing: "message_from_a_person", settles: "yes" }]] as never);
  assert.equal(likelySettledBy(w.sys, w.sys.correlator.situationOf(dev)!), null, "an interview confirmation never settles an account verification");
  const v = world();
  const inv = v.add("inv", "recruiting@aws.amazon.com", "Interview invitation: please pick a time", "2026-11-05T09:00:00Z");
  const ok = v.add("ok", "no-reply@developer.amazon.com", "Your Amazon Developer account is confirmed", "2026-11-06T09:00:00Z");
  const iv = v.add("iv", "recruiting@aws.amazon.com", "Interview confirmed", "2026-11-07T09:00:00Z");
  v.sys.brief = new Map([[inv, { ...PAY, kindOfThing: "invitation", action: "respond_or_act" }], [ok, { ...TRIP, kindOfThing: "identity_or_verification" }]] as never);
  assert.equal(likelySettledBy(v.sys, v.sys.correlator.situationOf(inv)!)?.eventId, iv, "the account notice is skipped; the interview confirmation is named");
});

test("likely settled (release 101): the nine live pairs of 17 Nov, re-created with invented names, keep only the right ones", () => {
  const { sys, add } = world();
  const R = (kindOfThing: string, action = "respond_or_act") => ({ ...PAY, kindOfThing, action });
  const C = (kindOfThing: string) => ({ ...TRIP, kindOfThing, settles: "yes" });
  // The confirmations (all later than every ask).
  const iv = add("c-iv", "recruiting@aws.bigshop.example", "Re: Sam - Your upcoming interview with Cloud", "2026-11-16T12:00:00Z");
  const sent = add("c-sent", "no-reply@coinvault.example", "You sent [amount] to Sam Rivera", "2026-11-13T08:00:00Z");
  const sub = add("c-sub", "team@hackhub.example", "Submission confirmed: Capture Gate", "2026-11-10T23:00:00Z");
  const rec = add("c-rec", "invoice@modelco.example", "Your receipt from Modelco #1234", "2026-11-12T08:00:00Z");
  const asks: [string, string, string, object, string | null][] = [
    ["a1", "talent@bigshop.example", "Sam Rivera, Bigshop wants to interview you!", R("appointment_or_event"), iv],
    ["a2", "alerts@coinvault.example", "Action required on your crypto account", R("circular_or_notice"), null],
    ["a3", "jobs@aws.bigshop.example", "Action required for your Cloud application - complete assessment", R("other"), null],
    ["a4", "dev@developer.bigshop.example", "[Reminder - Action Required] Verify your Bigshop Developer Account", R("identity_or_verification"), null],
    ["a5", "news@hackhub.example", "Submission to Paylane AI Hackathon started", R("other"), sub],
    ["a6", "test@assess.bigshop.example", "Reminder to complete your Bigshop Assessment", R("other"), null],
    ["a7", "billing@modelco.example", "Your subscription access has been paused", R("payment_or_invoice", "pay"), rec],
    ["a8", "billing@modelco.example", "[amount] payment to Modelco was unsuccessful", R("payment_or_invoice", "pay"), rec],
    ["a9", "hello@hackhub.example", "Submission checklist: it's go time! - Paylane AI Hackathon", R("circular_or_notice"), sub],
  ];
  const ids = asks.map(([id, from, title]) => add(id, from, title, "2026-11-05T09:00:00Z"));
  sys.brief = new Map([...ids.map((e, i) => [e, asks[i]![3]]), [iv, C("message_from_a_person")], [sent, C("payment_or_invoice")], [sub, C("other")], [rec, C("payment_or_invoice")]] as never);
  asks.forEach(([, , title, , want], i) => assert.equal(likelySettledBy(sys, sys.correlator.situationOf(ids[i]!)!)?.eventId ?? null, want, title));
});

test("story: other cards from the same organisation; reply target: never an automated address; the card's day", () => {
  const { sys, add } = world();
  const rem = add("ry", "no-reply@service.ryanairemail.com", "Reminder: your balance is due", "2026-09-28T09:00:00Z");
  add("it", "Itinerary@ryanair.com", "Your travel itinerary", "2026-09-29T09:00:00Z");
  const rel = relatedCards(sys, sys.correlator.situationOf(rem)!);
  assert.equal(rel.length, 1); assert.match(rel[0]!.title, /itinerary/i);
  assert.equal(replyTarget(sys, sys.correlator.situationOf(rem)!), null, "no-reply cannot receive a reply");
  const inv = add("inv", "maya.chen@stripe.example", "Interview invitation", "2026-09-30T09:00:00Z");
  assert.equal(replyTarget(sys, sys.correlator.situationOf(inv)!)?.author, "maya.chen@stripe.example");
  assert.equal(dayOffsetFor("2026-11-18T10:00", "2026-11-16"), 2);
  assert.equal(dayOffsetFor("2027-06-01", "2026-11-16"), null, "beyond 60 days");
  assert.equal(dayOffsetFor("soon", "2026-11-16"), null);
});

test("follow-up to an organisation: to the address that last wrote, unless it cannot receive replies", () => {
  const { sys, add } = world();
  const p = (id: string) => { const s = sys.store.get(sys.correlator.situationOf(id)!); s.state = "watching"; sys.store.save(s, s.version); return s.id; };
  const noReply = p(add("cit", "no-reply@regionalenergy.example", "Grant application received", "2026-09-20T09:00:00Z"));
  const desk = p(add("desk", "grants@regionalenergy.example", "Your application", "2026-09-21T09:00:00Z"));
  const card = (id: string) => projectSituation(sys, SESSION, id)!;
  if (card(noReply).section === "Waiting" || card(noReply).waiting) assert.deepEqual(followUpOf(sys, noReply), { ok: false, reason: "NO_REPLY_ADDRESS" });
  const f = followUpOf(sys, desk);
  if (card(desk).section === "Waiting" || card(desk).waiting) { assert.ok(f.ok); if (f.ok) assert.deepEqual(f.request.recipients, [{ address: "grants@regionalenergy.example" }]); }
  else assert.deepEqual(f, { ok: false, reason: "NOT_WAITING_ON_A_PERSON" });
});

test("names: mail-system names are cleaned; a department alone falls back to the organisation", () => {
  assert.equal(cleanName("No_Reply_CustomerService"), null);
  assert.equal(cleanName("No_Reply_REN"), "REN");
  assert.equal(cleanName("REN.NoReply"), "REN");
  assert.equal(cleanName("Ryanair Customer Service"), "Ryanair");
  assert.equal(cleanName("Maya Chen"), "Maya Chen");
  assert.equal(cleanName("PayPal"), "PayPal"); assert.equal(cleanName("McDonald's"), "McDonald's"); assert.equal(cleanName("LinkedIn"), "LinkedIn");
});

test("suggested reply draft: to the newest sender in their thread, refused for a no-reply sender, saved once", async () => {
  const { sys, add } = world();
  const calls: Record<string, unknown>[] = [];
  const deps = { propose: async (_u: unknown, _a: string, p: { action: { params: Record<string, unknown> } }) => { calls.push(p.action.params); return { ok: true, proposal: { id: "p1", evidence: [] } }; }, execute: async () => ({ ok: true, execution: { googleResourceRef: { draftId: "d", messageId: "m" } } }) } as never;
  const inv = sys.correlator.situationOf(add("inv", "maya.chen@stripe.example", "Interview invitation", "2026-09-30T09:00:00Z"))!;
  assert.equal((await replyDraft(USER, sys, inv, { body: "Hi", suggested: true, target: "someone-else" }, deps)).status, 409, "bound to the message shown");
  const r = await replyDraft(USER, sys, inv, { body: "Hi Maya, Tuesday works.", suggested: true, target: "inv", to: ["evil@x.example"] }, deps);
  assert.equal(r.status, 200);
  assert.deepEqual(calls[0]!.to, ["maya.chen@stripe.example"], "the recipient is the message's own sender, never the page's");
  assert.equal((await replyDraft(USER, sys, inv, { body: "Hi Maya, Tuesday works.", suggested: true, target: "inv" }, deps)).body && calls.length, 1, "a second tap saves nothing new");
  const nr = sys.correlator.situationOf(add("nr", "no-reply@shop.example", "Your order", "2026-09-30T10:00:00Z"))!;
  assert.equal((await replyDraft(USER, sys, nr, { body: "x", suggested: true }, deps)).status, 409);
});
