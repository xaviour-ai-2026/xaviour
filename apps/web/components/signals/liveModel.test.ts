/**
 * Live Now model tests — filtering, urgency, order, rail cap. Pure; no DOM.
 * Run: pnpm test:live
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Signal } from "@xaviour/core/schemas";
import { dict } from "../../lib/i18n";
import { expiryLabel, isLive, liveSet, railView, RAIL_MAX, urgencyOf } from "./liveModel";

const NOW = Date.parse("2026-08-18T12:00:00Z");
const ref = { providerMessageId: "m", providerConversationId: "t", sender: "x@y.z", receivedAt: "2026-08-18T11:00:00Z" };
const base = { title: "t", typeLabel: "l", meta: "m", alert: "none" as const, icon: "•", sourceRef: ref, createdAt: ref.receivedAt, summary: "s" };
const stated = (at: string) => ({ at, basis: "stated" as const });
const none = { at: null, basis: "none" as const };
const otp = (expiresAt: string, id = "otp"): Signal => ({ ...base, kind: "otp", signalId: id, expiresAt, expiry: { at: expiresAt, basis: "policy" }, note: "" });
const flight = (departsAt: string, id = "fl"): Signal => ({ ...base, kind: "flight", signalId: id, carrier: "BA", flightNumber: "1", route: "A→B", departsAt, expiry: stated(departsAt), detail: "", note: "" });
const event = (startsAt: string, endsAt: string, id = "ev"): Signal => ({ ...base, kind: "event", signalId: id, startsAt, endsAt, expiry: stated(endsAt), location: "", detail: "", note: "" });
const stay = (id = "st"): Signal => ({ ...base, kind: "reservation", signalId: id, venue: "v", expiry: none, detail: "", note: "" });
const security = (createdAt: string, id = "sec"): Signal => ({ ...base, createdAt, kind: "security", signalId: id, event: "sign_in", service: "Google", expiry: none, detail: "", note: "" });

test("a signal that states no expiry stays live and shows no countdown; a security event is urgent while fresh", () => {
  assert.equal(isLive(security("2026-08-18T11:00:00Z"), NOW), true);
  assert.equal(expiryLabel(undefined, NOW), "");
  assert.equal(urgencyOf(security("2026-08-18T11:00:00Z"), NOW), "now");
  assert.equal(urgencyOf(security("2026-08-17T11:00:00Z"), NOW), "soon");
});

test("expired OTP is not live; a live one is; ended events drop", () => {
  assert.equal(isLive(otp("2026-08-18T11:59:00Z"), NOW), false);
  assert.equal(isLive(otp("2026-08-18T12:05:00Z"), NOW), true);
  assert.equal(isLive(event("2026-08-18T10:00:00Z", "2026-08-18T11:00:00Z"), NOW), false);
  assert.equal(isLive(event("2026-08-18T11:30:00Z", "2026-08-18T12:30:00Z"), NOW), true);
});

test("urgency comes from time facts: OTP now; flight ≤24h now, ≤72h soon, else calm; event ≤1h now", () => {
  assert.equal(urgencyOf(otp("2026-08-18T12:05:00Z"), NOW), "now");
  assert.equal(urgencyOf(flight("2026-08-18T20:00:00Z"), NOW), "now");
  assert.equal(urgencyOf(flight("2026-08-20T20:00:00Z"), NOW), "soon");
  assert.equal(urgencyOf(flight("2026-08-25T20:00:00Z"), NOW), "calm");
  assert.equal(urgencyOf(event("2026-08-18T12:40:00Z", "2026-08-18T13:00:00Z"), NOW), "now");
  assert.equal(urgencyOf(event("2026-08-18T13:40:00Z", "2026-08-18T14:00:00Z"), NOW), "soon");
  assert.equal(urgencyOf(stay(), NOW), "soon");
});

test("liveSet orders most urgent first and keeps server order within a level; expired items are gone", () => {
  const set = liveSet([stay("a"), flight("2026-08-25T20:00:00Z", "calm"), otp("2026-08-18T11:00:00Z", "dead"), otp("2026-08-18T12:09:00Z", "code"), stay("b")], NOW);
  assert.deepEqual(set.map((l) => l.signal.signalId), ["code", "a", "b", "calm"]);
  assert.equal(set[0]!.expiresAt, Date.parse("2026-08-18T12:09:00Z"));
});

test("rail shows at most RAIL_MAX icons and folds the rest behind a count", () => {
  const many = Array.from({ length: RAIL_MAX + 3 }, (_, i) => stay(`s${i}`));
  const set = liveSet(many, NOW);
  const { visible, overflow } = railView(set, false);
  assert.equal(visible.length, RAIL_MAX); assert.equal(overflow, 3);
  const all = railView(set, true);
  assert.equal(all.visible.length, RAIL_MAX + 3); assert.equal(all.overflow, 0);
  assert.equal(railView(liveSet([stay("x")], NOW), false).overflow, 0);
});

test("expiry label counts down and says when gone", () => {
  assert.equal(expiryLabel(NOW + 9 * 60e3, NOW), "Expires in 9 min");
  assert.equal(expiryLabel(NOW - 1, NOW), "Expired — disappearing");
  assert.equal(expiryLabel(undefined, NOW), "");
});

test("expiry label speaks Spanish when handed the Spanish dictionary", () => {
  const es = dict("es");
  assert.equal(expiryLabel(NOW + 9 * 60e3, NOW, es, "es-ES"), "Caduca en 9 min");
  assert.equal(expiryLabel(NOW - 1, NOW, es, "es-ES"), "Caducado — desaparecerá en breve");
  assert.match(expiryLabel(NOW + 3 * 36e5, NOW, es, "es-ES"), /^Termina a las \d{2}:\d{2}$/);
  assert.equal(expiryLabel(undefined, NOW, es, "es-ES"), "");
});
