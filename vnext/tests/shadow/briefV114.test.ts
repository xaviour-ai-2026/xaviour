/**
 * Release 114 (20 Nov 2026): what a user tells Xaviour about their own mail.
 *   - "Never wait" people: found by address, read first, and never lowered by a keep-out rule.
 *   - The bar's level only ever hides items; a bad value hides nothing.
 *   - Candidates for the cards come from header counts only and never include the user, machines, mailbox providers
 *     or a VIP's own domain; a save accepts nothing that was not offered (route level, briefPrefs.ts).
 *   - Learned offers: one question, the stronger signal, never something already answered.
 *   - Header scan v2: emails per sender domain and conversations the user answered; an account whose first scan had
 *     finished gets ONE extra pass that fills only the new counts.
 * Every name is invented.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { backfillCandidates } from "../../src/brief/backfill.ts";
import { addressOf, applyMemory, isVip } from "../../src/brief/memoryRules.ts";
import { vipCard } from "../../src/clientProjection.ts";
import { arrive, build, OBJECTS, SCENARIO } from "../fixture.ts";
import { islandAt, listCandidates, peopleCandidates, pickOffer } from "../../../apps/web/server/vnext/briefPrefs.ts";
import { scanModeOf, volumePage } from "../../../apps/web/server/vnext/tidyWaiting.ts";

function sys() { const s = build(); arrive(s, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean)); return s; }

test("an address is read from either form; a never-wait person is matched by address, exactly", () => {
  assert.equal(addressOf("Marta Ruiz <Marta.Ruiz@Northwind.example>"), "marta.ruiz@northwind.example");
  assert.equal(addressOf("marta@northwind.example"), "marta@northwind.example");
  assert.equal(addressOf("no address here"), "");
  const vip = new Set(["marta@northwind.example"]);
  assert.equal(isVip(vip, "Marta <marta@northwind.example>"), true);
  assert.equal(isVip(vip, "Someone Else <other@northwind.example>"), false, "the same organisation is not the same person");
  assert.equal(isVip(new Set(), "marta@northwind.example"), false);
  assert.equal(isVip(undefined, "marta@northwind.example"), false);
});

test("a never-wait person's card is marked, and their mail is read before anything else in both orders", () => {
  const s = sys(), now = s.clock.nowMs();
  const all = backfillCandidates(s, new Set(), now, 100, "newest");
  assert.ok(all.length >= 1);
  const last = all[all.length - 1]!, address = addressOf(last.meta.author);
  assert.ok(address, "the fixture's sender has an address");
  assert.equal(vipCard(s, s.correlator.eventsOf(s.correlator.situationOf(last.id)!)), false, "nobody is marked before the owner says so");
  s.vip = new Set([address]);
  assert.equal(vipCard(s, s.correlator.eventsOf(s.correlator.situationOf(last.id)!)), true);
  for (const order of ["newest", "backlog"] as const) {
    const got = backfillCandidates(s, new Set(), now, 100, order);
    assert.equal(addressOf(got[0]!.meta.author), address, `${order}: the never-wait person first`);
    assert.deepEqual(got.map((e) => e.id).sort(), all.map((e) => e.id).sort(), "nothing is added or lost");
  }
});

test("a keep-out rule still lowers ordinary mail and still respects the floor (the engine skips it only for a never-wait person)", () => {
  const rules = [{ id: "r1", senderDomain: "northwind.example", kind: "any" }];
  const ordinary = { tier: "needs_owner", kind_of_thing: "marketing", stakes: "ordinary", consequence_if_ignored: "none" };
  assert.equal(applyMemory(ordinary, "northwind.example", rules).tier, "worth_knowing");
  assert.equal(applyMemory(ordinary, "northwind.example", []).tier, "needs_owner", "no rules (what a never-wait person's card is given): unchanged");
  const floor = applyMemory({ ...ordinary, kind_of_thing: "security_alert", stakes: "high" }, "northwind.example", rules);
  assert.deepEqual([floor.tier, floor.heldByFloor], ["needs_owner", true]);
});

test("the bar's level: needs ⊂ look ⊂ all; an unknown level hides nothing", () => {
  const items = ["deadline_soon", "send_in_flight", "code", "appointment", "travel", "reservation", "parcel"].map((kind) => ({ kind }));
  assert.deepEqual(islandAt(items, "needs").map((x) => x.kind), ["deadline_soon", "send_in_flight", "code"]);
  assert.deepEqual(islandAt(items, "look").map((x) => x.kind), ["deadline_soon", "send_in_flight", "code", "appointment", "travel", "reservation"]);
  for (const level of ["all", undefined, null, "loud", 3]) assert.equal(islandAt(items, level).length, items.length, `level ${String(level)}`);
});

test("people to offer: real correspondents, most exchanges first; never the user, a machine address or a one-off", () => {
  const times = new Map<string, number[]>([["marta@northwind.example", [1, 2, 3, 4]], ["laura@acme.example", [30, 40]], ["once@acme.example", [5]], ["no-reply@shop.example", [1, 1, 1, 1, 1]],
    ["sam@me.example", [1, 1, 1]], ["notifications@tool.example", [2, 2, 2]], ["chosen@acme.example", [9]]]);
  const got = peopleCandidates(times, new Set(["chosen@acme.example"]), new Set(["sam@me.example"]));
  assert.deepEqual(got.map((p) => p.address), ["chosen@acme.example", "marta@northwind.example", "laura@acme.example"]);
  assert.deepEqual(got.map((p) => p.on), [true, false, false], "someone already chosen is listed first, ticked, even with one exchange");
  assert.equal(got[1]!.usualHours, 2.5);
  assert.equal(got[2]!.usualHours, null, "fewer than three replies: no 'usual'");
  // Everyone chosen is always there to be taken off again: also with no reply history, and beyond the cap of six.
  const many = new Set(Array.from({ length: 9 }, (_, i) => `vip${i}@a.example`));
  const all = peopleCandidates(times, many, new Set());
  assert.equal(all.filter((p) => p.on).length, 9);
  assert.deepEqual(all.slice(0, 9).every((p) => p.on), true);
  assert.ok(peopleCandidates(new Map(Array.from({ length: 20 }, (_, i) => [`p${i}@a.example`, [1, 2]])), new Set(), new Set()).length <= 6);
});

test("senders to offer: a lot of mail and never answered; never a mailbox provider, a VIP's organisation or a low count", () => {
  const volume = [{ domain: "linkedin.com", messages: 212, replies: 0 }, { domain: "gmail.com", messages: 500, replies: 0 }, { domain: "northwind.example", messages: 90, replies: 0 },
    { domain: "client.example", messages: 80, replies: 4 }, { domain: "rare.example", messages: 3, replies: 0 }, { domain: "muted.example", messages: 2, replies: 1 }];
  const got = listCandidates(volume, new Set(["muted.example"]), new Set(["northwind.example"]));
  assert.deepEqual(got.map((l) => l.domain), ["linkedin.com", "muted.example"]);
  assert.deepEqual(got.map((l) => l.on), [false, true], "a sender already kept out stays listed, switched on");
});

test("learned offers: one question, the stronger signal wins, nothing already answered is asked again", () => {
  const none = { vip: new Set<string>(), declinedVip: new Set<string>(), self: new Set(["sam@me.example"]), everRuled: new Set<string>() };
  assert.equal(pickOffer(new Map([["shop.example", 2]]), new Map([["marta@northwind.example", 2]]), none), null, "two is not a habit");
  assert.deepEqual(pickOffer(new Map([["shop.example", 3]]), new Map(), none), { kind: "mute", subject: "shop.example" });
  assert.deepEqual(pickOffer(new Map(), new Map([["marta@northwind.example", 4]]), none), { kind: "vip", subject: "marta@northwind.example" });
  assert.deepEqual(pickOffer(new Map([["shop.example", 3]]), new Map([["marta@northwind.example", 5]]), none), { kind: "vip", subject: "marta@northwind.example" });
  assert.deepEqual(pickOffer(new Map([["shop.example", 5]]), new Map([["marta@northwind.example", 5]]), none)?.kind, "mute", "a tie goes to the quieter change");
  assert.equal(pickOffer(new Map([["shop.example", 9], ["gmail.com", 9]]), new Map([["sam@me.example", 9], ["no-reply@x.example", 9]]), { ...none, everRuled: new Set(["shop.example"]) }), null, "declined or already ruled, a provider, the user, a machine");
  assert.equal(pickOffer(new Map([["northwind.example", 9]]), new Map([["marta@northwind.example", 9]]), { ...none, vip: new Set(["marta@northwind.example"]) }), null, "a never-wait person's organisation is not offered for keeping out, and they are not asked twice");
  assert.equal(pickOffer(new Map(), new Map([["marta@northwind.example", 9]]), { ...none, declinedVip: new Set(["marta@northwind.example"]) }), null, "'no' is remembered");
  // Never an organisation the user belongs to or answers, however often its mail was marked not relevant.
  assert.equal(pickOffer(new Map([["me.example", 9]]), new Map(), none), null, "the user's own organisation");
  assert.equal(pickOffer(new Map([["client.example", 9]]), new Map([["ana@client.example", 1]]), none), null, "someone there was answered lately");
  assert.equal(pickOffer(new Map([["client.example", 9]]), new Map(), { ...none, volume: [{ domain: "client.example", messages: 40, replies: 2 }] }), null, "the header scan saw the user answer them");
  assert.deepEqual(pickOffer(new Map([["shop.example", 9]]), new Map(), { ...none, volume: [{ domain: "shop.example", messages: 40, replies: 0 }] }), { kind: "mute", subject: "shop.example" });
});

test("header scan v2: emails per sender domain and the conversations the user answered afterwards", () => {
  const m = (threadId: string, from: string, at: string, sentByMe = false) => ({ id: `${threadId}-${at}`, threadId, from, to: [], at, sentByMe }) as never;
  const got = volumePage([
    m("t1", "News <news@shop.example>", "2026-01-01T10:00:00Z"), m("t1", "news@shop.example", "2026-01-02T10:00:00Z"),
    m("t2", "Marta <marta@northwind.example>", "2026-02-01T10:00:00Z"), m("t2", "sam@me.example", "2026-02-01T12:00:00Z", true), m("t2", "marta@northwind.example", "2026-02-02T10:00:00Z"),
    m("t3", "sam@me.example", "2026-03-01T09:00:00Z", true), m("t3", "late@slow.example", "2026-03-02T09:00:00Z"),
    m("t4", "marta@northwind.example", "2026-04-01T10:00:00Z"),
  ]);
  assert.deepEqual(got.get("shop.example"), { messages: 2, replies: 0, latestAt: "2026-01-02T10:00:00Z" });
  assert.deepEqual(got.get("northwind.example"), { messages: 3, replies: 1, latestAt: "2026-04-01T10:00:00Z" }, "one answered conversation counts once, however long");
  assert.equal(got.get("slow.example")!.replies, 0, "the user wrote first and never after: not an answer");
  assert.equal(got.has("me.example"), false, "the user's own messages are not a sender");
});

test("which scan runs: a new account fills everything; a finished first scan gets one counts-only pass; nothing repeats", () => {
  assert.deepEqual(scanModeOf(null), { mode: "all", restart: false, finished: false });
  assert.deepEqual(scanModeOf({ version: 1, done: false }), { mode: "legacy", restart: false, finished: false }, "a first scan under way finishes as it started");
  assert.deepEqual(scanModeOf({ version: 1, done: true }), { mode: "volume", restart: true, finished: false });
  assert.deepEqual(scanModeOf({ version: 3, done: false }), { mode: "volume", restart: false, finished: false });
  assert.deepEqual(scanModeOf({ version: 3, done: true }), { mode: "volume", restart: false, finished: true }, "the extra pass happens once");
  assert.deepEqual(scanModeOf({ version: 2, done: true }), { mode: "all", restart: false, finished: true });
});
