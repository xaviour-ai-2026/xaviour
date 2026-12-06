/**
 * Brief island (phase 4, pilot owner only): windows of the time-bound kinds, the "unexpected code or login alert"
 * raise, and that nothing changes while the switch is off. The Brief readings are scripted; no model, no network.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { attentionOf } from "../src/attention.ts";
import { timelyWindow } from "../src/liveNow.ts";
import type { BriefTimely } from "../src/system.ts";
import { arrive, build, OBJECTS, SELF } from "./fixture.ts";

const H = 3_600_000;
const at = (iso: string) => Date.parse(iso);

test("a requested code lives 15 minutes from arrival; an unexpected one is never an island item", () => {
  const w = timelyWindow({ tier: "timely_only", timelyKind: "sign_in_code", timelyMoment: null }, "2026-11-16T10:00:00Z")!;
  assert.deepEqual([w.kind, w.from, w.until], ["code", at("2026-11-16T10:00:00Z"), at("2026-11-16T10:15:00Z")]);
  assert.equal(timelyWindow({ tier: "worth_knowing", timelyKind: "sign_in_code", timelyMoment: null }, "2026-11-16T10:00:00Z"), null);
});

test("a parcel stays until its delivery day ends (three days when no day is given)", () => {
  assert.equal(timelyWindow({ tier: "timely_only", timelyKind: "parcel", timelyMoment: "2026-11-18" }, "2026-11-16T10:00:00Z")!.until, at("2026-11-18T23:59:59.999Z"));
  assert.equal(timelyWindow({ tier: "timely_only", timelyKind: "parcel", timelyMoment: null }, "2026-11-16T10:00:00Z")!.until, at("2026-11-16T10:00:00Z") + 72 * H);
});

test("a trip shows from three days before and leaves six hours after; a table from two days, an appointment from one", () => {
  const trip = timelyWindow({ tier: "timely_only", timelyKind: "travel", timelyMoment: "2026-12-04T06:30" }, "2026-11-01T10:00:00Z")!;
  assert.deepEqual([trip.from, trip.until], [at("2026-12-04T06:30:00Z") - 72 * H, at("2026-12-04T06:30:00Z") + 6 * H]);
  assert.equal(timelyWindow({ tier: "timely_only", timelyKind: "reservation", timelyMoment: "2026-11-20T19:30" }, "2026-11-01T10:00:00Z")!.from, at("2026-11-20T19:30:00Z") - 48 * H);
  const day = timelyWindow({ tier: "worth_knowing", timelyKind: "appointment", timelyMoment: "2026-11-20" }, "2026-11-01T10:00:00Z")!;
  assert.deepEqual([day.kind, day.from, day.until], ["appointment", at("2026-11-20T00:00:00Z") - 24 * H, at("2026-11-20T23:59:59.999Z") + 2 * H]);
  assert.equal(timelyWindow({ tier: "timely_only", timelyKind: "travel", timelyMoment: null }, "2026-11-01T10:00:00Z"), null, "no moment, no window");
  assert.equal(timelyWindow({ tier: "timely_only", timelyKind: "none", timelyMoment: "2026-11-20" }, "2026-11-01T10:00:00Z"), null);
});

function codeSystem(reading: BriefTimely | null, island: boolean) {
  const sys = build();
  const auth = "no-reply@accounts.example";
  sys.graph.add(auth, "org", [auth], "automated", "deterministic");
  arrive(sys, [{ ...OBJECTS.m1!, objectId: "code1", containerId: "thc1", author: auth, participants: [auth, SELF], title: "Your verification code is 482913", body: "unused", occurredAt: "2026-10-01T09:00:00.000Z" }]);
  const ev = sys.log.byObject("code1")!;
  if (reading) sys.brief = new Map([[ev.id, reading]]);
  sys.island = island;
  return { sys, sit: sys.store.get(sys.correlator.situationOf(ev.id)!) };
}
const read = (tier: string, kindOfThing: string, timelyKind = "none"): BriefTimely => ({ tier, kindOfThing, stakes: "high", timelyKind, timelyMoment: null });

test("a code the owner asked for stays quiet; an unexpected code or a login alert becomes worth knowing", () => {
  { const { sys, sit } = codeSystem(read("timely_only", "identity_or_verification", "sign_in_code"), true); assert.equal(attentionOf(sys, sit), "quiet"); }
  { const { sys, sit } = codeSystem(read("worth_knowing", "identity_or_verification", "sign_in_code"), true); assert.equal(attentionOf(sys, sit), "must_know"); }
  { const { sys, sit } = codeSystem(read("worth_knowing", "security_alert"), true); assert.equal(attentionOf(sys, sit), "must_know"); }
});

test("with the switch off, or with no reading, nothing changes", () => {
  { const { sys, sit } = codeSystem(read("worth_knowing", "security_alert"), false); assert.equal(attentionOf(sys, sit), "quiet"); }
  { const { sys, sit } = codeSystem(null, true); assert.equal(attentionOf(sys, sit), "quiet"); }
});

test("migration 0026 allows exactly the Live Now kinds the code can store", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sql = readFileSync(path.resolve(here, "..", "..", "apps", "web", "db", "migrations", "0026_vnext_live_island_kinds.sql"), "utf8");
  const m = /CHECK \(kind IN \(([^)]*)\)\)/.exec(sql);
  assert.deepEqual([...m![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort(), ["appointment", "code", "deadline_soon", "parcel", "reservation", "send_in_flight", "travel"]);
});

test("Live Now shows an island item only while its window is open, and only with the switch on", async () => {
  const { liveNowOf, refreshLive } = await import("../src/liveNow.ts");
  const make = (island: boolean) => {
    const { sys, sit } = codeSystem(null, island);
    const ev = sys.correlator.eventsOf(sit.id)[0]!;
    sys.brief = new Map([[ev.id, { tier: "timely_only", kindOfThing: "booking_or_travel", stakes: "ordinary", timelyKind: "travel", timelyMoment: "2026-10-02T08:00" }]]);
    return { sys, sit };
  };
  const renewAll = (sys: ReturnType<typeof build>) => { for (const a of sys.accounts) sys.leases.renew(a.accountId, a.source); };
  const on = make(true); renewAll(on.sys);
  refreshLive(on.sys);
  assert.equal(liveNowOf(on.sys, on.sit.id)?.kind, "travel");
  assert.equal(liveNowOf(on.sys, on.sit.id)?.label, "Trip coming up");
  const off = make(false); renewAll(off.sys);
  refreshLive(off.sys);
  assert.equal(liveNowOf(off.sys, off.sit.id), null, "switch off: no island item");
  on.sys.clock.advance(30 * 3_600_000); renewAll(on.sys); // past 08:00 + 6 hours, with a fresh read
  refreshLive(on.sys);
  assert.equal(liveNowOf(on.sys, on.sit.id), null, "it leaves by itself after the trip");
});
