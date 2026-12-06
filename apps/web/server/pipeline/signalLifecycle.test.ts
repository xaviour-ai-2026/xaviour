import assert from "node:assert/strict";
import { test } from "node:test";
import type { Signal } from "@xaviour/core/schemas";
import { activeSignals, verifySignals, invalidateSignals, resolveLiveSignal, type SignalLives, type SignalLifeStore } from "./signalLifecycle";
const signal = (id: string, expiry: string | null = null) => ({ signalId: id, expiry: { at: expiry, basis: expiry ? "stated" : "none" } }) as Signal;
function memory(): SignalLifeStore {
  const records: SignalLives = {};
  return { read: async () => structuredClone(records), update: async (fn) => { fn(records); } };
}
test("resolution survives rebuild and is idempotent", async () => {
  const db = memory(), signals = [signal("a"), signal("b")];
  await verifySignals(db, signals, 1000);
  assert.equal(await resolveLiveSignal(db, "a", 1100), true);
  const first = (await db.read()).a!.resolvedAt;
  assert.equal(await resolveLiveSignal(db, "a", 1200), true);
  assert.equal((await db.read()).a!.resolvedAt, first);
  await verifySignals(db, signals, 1300);
  assert.deepEqual(activeSignals(signals, await db.read(), 1400).map((s) => s.signalId), ["b"]);
  assert.equal(await resolveLiveSignal(db, "unknown"), false);
  assert.equal(await resolveLiveSignal(db, "__proto__"), false);
});
test("expiry and freshness enforced on cached reads at exact boundary", async () => {
  const db = memory(), signals = [signal("a", new Date(2000).toISOString()), signal("b")];
  await verifySignals(db, signals, 1000);
  assert.equal(activeSignals(signals, await db.read(), 1999).length, 2);
  assert.deepEqual(activeSignals(signals, await db.read(), 2000).map((s) => s.signalId), ["b"]);
  assert.equal(activeSignals(signals, await db.read(), 301000).length, 0);
  assert.equal(activeSignals(signals, {}, 1001).length, 0);
});
test("omission and failed refresh revoke cached signals", async () => {
  const db = memory(), old = [signal("a"), signal("b")];
  await verifySignals(db, old, 1000);
  await verifySignals(db, [old[1]!], 2000);
  assert.deepEqual(activeSignals(old, await db.read(), 2001).map((s) => s.signalId), ["b"]);
  await invalidateSignals(db);
  assert.deepEqual(activeSignals(old, await db.read(), 2002), []);
});
test("accounts isolate equal signal IDs", async () => {
  const a = memory(), b = memory(), signals = [signal("same")];
  await verifySignals(a, signals, 1000); await verifySignals(b, signals, 1000);
  await resolveLiveSignal(a, "same", 1001);
  assert.equal(activeSignals(signals, await a.read(), 1002).length, 0);
  assert.equal(activeSignals(signals, await b.read(), 1002).length, 1);
});
