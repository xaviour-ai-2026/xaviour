/**
 * Release 112 (19 Nov 2026): the Brief for every admitted user, with its guardrails.
 *   - briefUser: "all", a list, or (absent) the reconciliation pilot only; reconciliation itself stays one account.
 *   - Consent: nobody but the pilot account has mail read through Anthropic's API before they agreed to this notice.
 *   - A service-wide daily spend ceiling: backfills pause near it, every model stops at it, an unreadable total pauses
 *     backfills only; a bad setting falls back to the default, never to "no ceiling".
 *   - Background sync rotates: every enrolled account gets its turn, also past the 25th.
 *   - The boot warm-up covers other enrolled users, bounded, without the pilot twice.
 * Every name is invented; the database, Gmail and the models are scripted.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptedIn, BRIEF_NOTICE_VERSION, briefConsented, resetConsentCache, setBriefConsent, type ConsentStore } from "../../../apps/web/server/vnext/briefConsent.ts";
import { briefPageFor, briefShadowOn, islandFor } from "../../../apps/web/server/vnext/briefShadow.ts";
import { briefUser, reconcileFor } from "../../../apps/web/server/vnext/gate.ts";
import { budgetOf, globalBudget, globalCapUsd, noteSpend, resetGlobalSpend } from "../../../apps/web/server/vnext/spendCeiling.ts";
import { rotation, tick } from "../../../apps/web/server/jobs/vnextSync.ts";

const PILOT = { tenantId: "t1", userId: "u1" }, ANA = { tenantId: "t2", userId: "ana" }, BO = { tenantId: "t3", userId: "bo" };
const ON = { XAVIOUR_VNEXT_BRIEF_PAGE: "on", XAVIOUR_VNEXT_BRIEF_ISLAND: "on", XAVIOUR_VNEXT_BRIEF_SHADOW: "on", ANTHROPIC_API_KEY: "test" };

test("briefUser: absent = the pilot only; a list = those pairs; all = everyone; reconciliation never widens", () => {
  const pilotOnly = { XAVIOUR_VNEXT_RECONCILE_USER: "t1:u1" };
  assert.equal(briefUser(PILOT, pilotOnly), true);
  assert.equal(briefUser(ANA, pilotOnly), false);
  const listed = { ...pilotOnly, XAVIOUR_VNEXT_BRIEF_USERS: "t2:ana, bad pair, t9:*" };
  assert.deepEqual([briefUser(PILOT, listed), briefUser(ANA, listed), briefUser(BO, listed), briefUser({ tenantId: "t9", userId: "x" }, listed)], [true, true, false, false]);
  const all = { ...pilotOnly, XAVIOUR_VNEXT_BRIEF_USERS: "all" };
  assert.deepEqual([briefUser(ANA, all), briefUser(BO, all)], [true, true]);
  assert.equal(briefUser(ANA, { XAVIOUR_VNEXT_BRIEF_USERS: "ALL" }), false, "only the exact word opens it");
  assert.deepEqual([reconcileFor(ANA, all), reconcileFor(PILOT, all)], [false, true], "card grouping stays a one-account pilot");
  assert.deepEqual([briefPageFor(ANA, { ...all, ...ON }), islandFor(ANA, { ...all, ...ON }), briefShadowOn(ANA, { ...all, ...ON })], [true, true, true]);
  assert.equal(briefPageFor(ANA, { ...all, ...ON, XAVIOUR_VNEXT_BRIEF_PAGE: "off" }), false, "each feature switch still has to be on");
});

function store(initial: unknown = null, fail = false) {
  let value = initial; const calls: string[] = [];
  const s: ConsentStore = { read: async () => { calls.push("read"); if (fail) throw new Error("db away"); return value; }, write: async (_u, v) => { calls.push(v ? "accept" : "withdraw"); value = v; } };
  return { s, calls, get: () => value };
}
test("consent: the pilot reads without asking; anyone else only after agreeing to THIS notice; an outage reads as no", async () => {
  const env = { XAVIOUR_VNEXT_RECONCILE_USER: "t1:u1" }, u = (x: typeof ANA) => ({ ...x, sessionId: "s" }) as never;
  resetConsentCache();
  const none = store();
  assert.equal(await briefConsented(u(PILOT), env, none.s), true);
  assert.deepEqual(none.calls, [], "the pilot is never looked up");
  assert.equal(await briefConsented(u(ANA), env, none.s, 1_000), false);
  assert.equal(await briefConsented(u(ANA), env, none.s, 2_000), false);
  assert.deepEqual(none.calls, ["read"], "cached for a minute");
  await setBriefConsent(u(ANA), true, none.s, 3_000);
  assert.equal(await briefConsented(u(ANA), env, none.s, 3_500), true, "agreeing takes effect at once");
  assert.deepEqual(none.get(), { version: BRIEF_NOTICE_VERSION, acceptedAt: new Date(3_000).toISOString() });
  await setBriefConsent(u(ANA), false, none.s, 4_000);
  assert.equal(await briefConsented(u(ANA), env, none.s, 4_500), false, "and so does withdrawing");
  assert.equal(none.get(), null);
  resetConsentCache();
  assert.equal(await briefConsented(u(BO), env, store({ version: "2026-01-01", acceptedAt: "2026-01-02T00:00:00Z" }).s), false, "an older notice does not count");
  assert.equal(await briefConsented(u({ tenantId: "t4", userId: "cy" }), env, store(null, true).s), false, "a database outage is a no, never a throw");
  for (const bad of [null, "yes", {}, { version: BRIEF_NOTICE_VERSION }, { version: BRIEF_NOTICE_VERSION, acceptedAt: "soon" }, { version: BRIEF_NOTICE_VERSION, acceptedAt: 5 }]) assert.equal(acceptedIn(bad), false);
});

test("the global ceiling: 60 % pauses backfills, 100 % stops models, an unreadable total is reported as such", async () => {
  assert.deepEqual(budgetOf(25, 10), { capUsd: 25, spentUsd: 10, nearly: false, exhausted: false });
  assert.deepEqual([budgetOf(25, 14.9).nearly, budgetOf(25, 15).nearly, budgetOf(25, 15).exhausted], [false, true, false]);
  assert.deepEqual([budgetOf(25, 25).nearly, budgetOf(25, 25).exhausted], [true, true]);
  // 6 Dec 2026: an unreadable total closes the ceiling (it used to leave it open for everything but the Brief reading).
  assert.deepEqual(budgetOf(25, null), { capUsd: 25, spentUsd: null, nearly: true, exhausted: true });
  for (const bad of [undefined, "", "0", "-5", "lots", "NaN"]) assert.equal(globalCapUsd({ XAVIOUR_VNEXT_MODEL_GLOBAL_DAILY_USD: bad }), 25, `"${bad}" is never "no ceiling"`);
  assert.equal(globalCapUsd({ XAVIOUR_VNEXT_MODEL_GLOBAL_DAILY_USD: "40" }), 40);

  resetGlobalSpend();
  let reads = 0; const t0 = Date.parse("2026-11-19T10:00:00Z");
  const read = async () => { reads++; return 20; };
  assert.equal((await globalBudget({}, t0, read)).spentUsd, 20);
  noteSpend(3);   // this process spends 3 more before the next read: 23 of 25
  const mid = await globalBudget({}, t0 + 30_000, read);
  assert.deepEqual([mid.spentUsd, mid.nearly, mid.exhausted, reads], [23, true, false, 1], "counted at once, without another read");
  noteSpend(2.5);
  assert.equal((await globalBudget({}, t0 + 40_000, read)).exhausted, true);
  assert.equal((await globalBudget({}, t0 + 61_000, read)).spentUsd, 20, "after a minute the stored total is read again");
  assert.equal(reads, 2);
  resetGlobalSpend();
  const down = await globalBudget({}, t0, async () => { throw new Error("no function yet"); });
  assert.deepEqual([down.spentUsd, down.nearly, down.exhausted], [null, true, true], "closed while the total cannot be read");
  resetGlobalSpend();
});

test("background sync rotates: 60 accounts are all read within three ticks, none twice before the others once", async () => {
  const all = Array.from({ length: 60 }, (_, i) => ({ tenantId: `t${String(i).padStart(2, "0")}`, userId: "u", googleAccountId: `a${i}` }));
  const seen: string[] = []; rotation.next = 0;
  const deps = { enumerate: async () => all, refresh: async (_u: unknown, id: string) => { seen.push(id); return "synced" as const; } };
  const first = await tick(deps as never);
  assert.equal(first.accounts, 25);
  await tick(deps as never); await tick(deps as never);
  assert.equal(new Set(seen.slice(0, 60)).size, 60, "every account had its turn before any came round again");
  assert.deepEqual(seen.slice(60), all.slice(0, 15).map((a) => a.googleAccountId), "then it wraps to the start");
  // A deploy stops a tick early: the next one starts at the first account that was not visited.
  rotation.next = 0; seen.length = 0; let n = 0;
  await tick(deps as never, () => ++n > 10);
  await tick(deps as never);
  assert.equal(seen[10], "a10");
  // Fewer accounts than the per-tick limit: each tick reads them all once.
  rotation.next = 0; seen.length = 0;
  await tick({ ...deps, enumerate: async () => all.slice(0, 3) } as never); await tick({ ...deps, enumerate: async () => all.slice(0, 3) } as never);
  assert.equal(seen.length, 6);
  rotation.next = 0;
});

test("warm-up: Brief users only, bounded, never the pilot twice, a failure does not stop the rest", async () => {
  const { warmOthers } = await import("../../../apps/web/server/vnext/data.ts");
  const list = async () => [{ tenantId: "t1", userId: "u1" }, { tenantId: "t2", userId: "ana" }, { tenantId: "t2", userId: "ana" }, { tenantId: "t3", userId: "bo" }, { tenantId: "t4", userId: "cy" }, { tenantId: "t5", userId: "di" }];
  const env = { XAVIOUR_VNEXT_RECONCILE_USER: "t1:u1", XAVIOUR_VNEXT_WARM_USERS: "2" };
  const warmed: string[] = [];
  const warm = async (u: { userId: string }) => { warmed.push(u.userId); if (u.userId === "ana") throw new Error("not connected"); };
  const n = await warmOthers(list, env, () => false, (u) => u.userId !== "bo", 0, warm as never);
  assert.deepEqual(warmed, ["ana", "cy", "di"], "the pilot (already warm) and a non-Brief user are skipped; ana is tried once");
  assert.equal(n, 2, "two succeeded: the bound counts successes");
  assert.equal(await warmOthers(list, { ...env, XAVIOUR_VNEXT_WARM_USERS: "0" }, () => false, () => true, 0, warm as never), 0, "0 switches it off");
  warmed.length = 0;
  await warmOthers(list, env, () => warmed.length >= 1, () => true, 0, warm as never);
  assert.equal(warmed.length, 1, "a stopping task warms nobody else");
  assert.equal(await warmOthers(async () => { throw new Error("db away"); }, env, () => false, () => true, 0, warm as never), 0, "never throws");
});

test("the Brief reading asks 'still allowed?' before every message: a withdrawal or the ceiling stops a run under way", async () => {
  const { briefShadowFor } = await import("../../../apps/web/server/vnext/briefShadow.ts");
  const env = { XAVIOUR_VNEXT_BRIEF_USERS: "all", XAVIOUR_VNEXT_BRIEF_SHADOW: "on", ANTHROPIC_API_KEY: "test-key-not-used" };
  let allowed = false, asked = 0;
  const read = await briefShadowFor(ANA, 0, env, async () => { asked++; return allowed; });
  assert.ok(read, "the reading is on for a Brief user");
  assert.equal(await read!({ receivedOn: "2026-11-19", subject: "s", text: "t" }), null, "not allowed: nothing is sent");
  assert.equal(asked, 1);
  const over = await briefShadowFor(ANA, 5, env, async () => { asked++; return true; });
  assert.equal(await over!({ receivedOn: "2026-11-19", subject: "s", text: "t" }), null, "the user's own daily cap comes first");
  assert.equal(asked, 1, "and is not even asked");
  assert.equal(await briefShadowFor(ANA, 0, { ...env, XAVIOUR_VNEXT_BRIEF_USERS: "t9:x" }), undefined, "not a Brief user: no reading at all");
});
