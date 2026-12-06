/**
 * XAV-71 (release 104): the journal replay applies each entry in the handler's replay mode (only the decided card's
 * island state is refreshed; no response card is built). This proves the fast mode rebuilds exactly the same system as
 * the previous full path: every card (section, level, reason, version, actions), the header and the island items.
 * Every name and address is invented.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { handle } from "../src/api/handler.ts";
import { projectCanvas, projectSituation } from "../src/clientProjection.ts";
import { journalEntryFor, rebuild, snapshotState, type DurableAction, type UserState } from "../src/state/durable.ts";
import { durableSnapshot } from "../src/system.ts";
import { arrive, build, OBJECTS, SCENARIO, SELF, SESSION } from "./fixture.ts";

const NOW = "2026-10-01T10:00:00.000Z";
const mail = (id: string, author: string, title: string, at: string, thread = `th-${id}`) => ({ ...OBJECTS.m1!, objectId: id, containerId: thread, author, participants: [author, SELF], title, body: "Please see below.", occurredAt: at });

function world() {
  const sys = build();
  arrive(sys, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean));
  const extra = [
    mail("x1", "billing@power.example", "Your invoice is due tomorrow", "2026-10-01T08:20:00.000Z"),
    mail("x2", "no-reply@bank.example", "Action required: confirm your details", "2026-10-01T08:25:00.000Z"),
    mail("x3", "bookings@table.example", "Your table for two is booked", "2026-10-01T08:30:00.000Z"),
    mail("x4", "ana@friends.example", "Can you send the photos?", "2026-10-01T08:35:00.000Z"),
    mail("x5", "billing@power.example", "Payment received, thank you", "2026-10-01T08:50:00.000Z", "th-x1"),
    mail("x6", "hello@clinic.example", "Your appointment is confirmed", "2026-10-01T08:55:00.000Z"),
  ];
  for (const o of extra) sys.graph.add(o.author, o.author.startsWith("ana") ? "person" : "org", [o.author], o.author.startsWith("ana") ? "unknown_external" : "automated", "deterministic");
  arrive(sys, extra);
  return sys;
}

/**
 * The owner's taps, journaled the way the web binding records them, each on the card as it read at that moment: only
 * the mail up to `upTo` was in, so later mail lands BETWEEN entries on replay (review of 104: that interleaving is what
 * the replay mode touches).
 */
function journal(state: UserState, taps: { obj: string; upTo: string; verb: "decision" | "correction"; body: Record<string, unknown> }[], briefReadings: UserState["briefReadings"]): DurableAction[] {
  const actions: DurableAction[] = [];
  const order = [...state.events].sort((a, b) => a.seq - b.seq);
  for (const t of taps) {
    const cut = order.findIndex((e) => e.event.providerRef.objectId === t.upTo) + 1;
    const r = rebuild({ ...state, events: order.slice(0, cut), actions, briefReadings }, { now: NOW, island: true, referenceReplay: true });
    const ev = r.ids.toMemory.get(state.events.find((e) => e.event.providerRef.objectId === t.obj)!.id)!;
    const sid = r.sys.correlator.situationOf(ev)!, card = projectSituation(r.sys, SESSION, sid)!;
    const res = handle(r.sys, SESSION, "POST", `/api/vnext/situations/${sid}/${t.verb}`, { ...t.body, version: card.version });
    if (res.status !== 200) continue;   // not offered on this card then: the owner could not have tapped it
    actions.push({ id: randomUUID(), seq: 9_000 + actions.length, at: NOW, ...journalEntryFor(r.sys, r.ids, r.maxSeq, sid, t.verb, t.body, card.version, null)! });
  }
  return actions;
}

test("the fast replay rebuilds exactly what the full replay rebuilds: cards, versions, header and island", () => {
  const sys = world();
  const { state, ids } = snapshotState(sys, [{ accountId: OBJECTS.m1!.accountId, email: SELF }]);
  const durable = (obj: string) => ids.toDurable.get(sys.log.byObject(obj)!.id)!;
  // Island items (a table booking tomorrow evening) and Brief readings, so Live Now is exercised as well.
  const briefReadings = [
    { eventId: durable("x3"), tier: "timely_only", kindOfThing: "booking_or_travel", stakes: "ordinary", timelyKind: "reservation", timelyMoment: "2026-10-02T19:30", action: "none", deadline: null, consequence: "none", settles: "no" },
    { eventId: durable("x6"), tier: "timely_only", kindOfThing: "appointment_or_event", stakes: "ordinary", timelyKind: "appointment", timelyMoment: "2026-10-02T09:00", action: "none", deadline: null, consequence: "none", settles: "no" },
    { eventId: durable("x1"), tier: "needs_owner", kindOfThing: "payment_or_invoice", stakes: "high", timelyKind: "none", timelyMoment: null, action: "pay", deadline: "2026-10-02", consequence: "financial_or_legal", settles: "no" },
  ];
  const actions = journal(state, [
    { obj: "x2", upTo: "x2", verb: "decision", body: { action: "acknowledge", close: true } },
    { obj: "x1", upTo: "x3", verb: "correction", body: { correction: "xaviour_got_this_wrong" } },
    { obj: "x4", upTo: "x4", verb: "correction", body: { correction: "not_important" } },
    { obj: "x3", upTo: "x4", verb: "decision", body: { action: "acknowledge", close: true } },
    { obj: "m1", upTo: "x5", verb: "decision", body: { action: "defer", until: "2026-10-03T09:00:00.000Z" } },
    { obj: "x6", upTo: "x6", verb: "correction", body: { correction: "this_is_mine" } },
  ], briefReadings);
  const after = new Set(actions.map((a) => a.basedOnSeq));
  assert.ok(after.size >= 3, "entries were taken at several points in the mail, with mail arriving between them");
  assert.ok(actions.length >= 3, `enough taps were journaled (${actions.length})`);
  const full = { ...state, actions, briefReadings };
  const a = rebuild(full, { now: NOW, island: true, referenceReplay: true });
  const b = rebuild(full, { now: NOW, island: true });
  assert.deepEqual(b.report.skipped, a.report.skipped);
  assert.equal(b.report.applied, a.report.applied);
  const canvas = (r: typeof a) => JSON.parse(JSON.stringify(projectCanvas(r.sys, SESSION)));
  assert.deepEqual(canvas(b), canvas(a), "every card, version, section and the header (Live Now included) are identical");
  const live = (r: typeof a) => [...r.sys.live].map(([k, l]) => [k, l.resolvedAt, l.verifiedUntil]).sort();
  assert.deepEqual(live(b), live(a), "the island's items and their resolutions are identical");
  const parties = (r: typeof a) => [...r.sys.graph.parties.values()].map((p) => [p.id, p.display, p.kind]).sort();
  assert.deepEqual(parties(b), parties(a), "the same parties, with the same ids");
  const visible = (r: typeof a) => { const d = JSON.parse(JSON.stringify(durableSnapshot(r.sys))) as Record<string, unknown>; delete d.live; return d; };
  assert.deepEqual(visible(b), visible(a), "the same durable snapshot (island items compared above)");
  assert.ok(live(a).length > 0 && a.report.applied >= 3, `the island and several entries were exercised (${live(a).length} items, ${a.report.applied} applied)`);
});
