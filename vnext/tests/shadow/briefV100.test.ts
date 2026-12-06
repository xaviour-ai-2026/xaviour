/**
 * Release 100 (owner-approved v12 plan, 16 Nov 2026), server side: forgetting one memory rule, the memory routes'
 * page switch, readable names on People rows, and the owner's open promise on a card. No database (a scripted client
 * and store); every name and address is invented.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { cachedName, senderNames } from "../../../apps/web/server/vnext/briefActions.ts";
import { forgetRule, memoryList, type MemoryStore, type WithMemoryStore } from "../../../apps/web/server/vnext/briefMemory.ts";
import { nameFromAddress, withThreads } from "../../../apps/web/server/vnext/briefPeople.ts";
import { projectCanvas, projectSituation } from "../../src/clientProjection.ts";
import { PgStateStore } from "../../src/state/pgStateStore.ts";
import { arrive, build, IKER, main, MARTA, OBJECTS, SCENARIO, SESSION, UNRELATED } from "../fixture.ts";

const OWNER = { tenantId: "t1", userId: "u1" } as never;
const PAGE_ON = { XAVIOUR_VNEXT_RECONCILE_USER: "t1:u1", XAVIOUR_VNEXT_BRIEF_PAGE: "on" };
const RULE = "11111111-1111-4111-8111-111111111111";

/** A scripted store: records each call, answers with the rules given and how many rows a revoke touched. */
function store(rules: { id: string; senderDomain: string; kind: string }[], revoked = 1) {
  const calls: unknown[] = [];
  const s: MemoryStore = { listMemoryRules: async () => { calls.push(["load"]); return rules.map((r) => ({ ...r, paused: false })); }, revokeMemoryRule: async (id) => { calls.push(["revoke", id]); return revoked; }, setMemoryRulePaused: async (id, paused) => { calls.push(["pause", id, paused]); return revoked; } };
  const withStore: WithMemoryStore = async (_u, fn) => fn(s);
  return { withStore, calls };
}

test("revokeMemoryRule: one rule by id, for this tenant and user only, never a DELETE", async () => {
  const seen: { text: string; values?: unknown[] }[] = [];
  const client = { query: async (text: string, values?: unknown[]) => { seen.push({ text, values }); return { rows: [], rowCount: 1 }; } };
  const n = await new PgStateStore(client, { tenantId: "t1", userId: "u1" }).revokeMemoryRule(RULE);
  assert.equal(n, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.text, "UPDATE vnext_memory_rules SET revoked_at = now() WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND revoked_at IS NULL");
  assert.deepEqual(seen[0]!.values, ["t1", "u1", RULE]);
  assert.doesNotMatch(seen[0]!.text, /DELETE/i);
});

test("memory routes are 404 without the Brief page switch, and for anyone but the pilot owner", async () => {
  const { withStore, calls } = store([{ id: RULE, senderDomain: "shop.example", kind: "marketing" }]);
  assert.equal((await memoryList(OWNER, { XAVIOUR_VNEXT_RECONCILE_USER: "t1:u1" }, withStore)).status, 404);
  assert.equal((await forgetRule(OWNER, RULE, { XAVIOUR_VNEXT_RECONCILE_USER: "t1:u1" }, withStore)).status, 404);
  assert.equal((await memoryList({ tenantId: "t1", userId: "other" } as never, PAGE_ON, withStore)).status, 404);
  assert.equal((await forgetRule({ tenantId: "t1", userId: "other" } as never, RULE, PAGE_ON, withStore)).status, 404);
  assert.equal(calls.length, 0, "the store is never touched when the page is off");
});

test("memory list and forget for the pilot owner: closed codes only; a bad or unknown id is 404 before or after the query", async () => {
  const { withStore, calls } = store([{ id: RULE, senderDomain: "shop.example", kind: "marketing", extra: "x" } as never]);
  assert.deepEqual(await memoryList(OWNER, PAGE_ON, withStore), { status: 200, body: { rules: [{ id: RULE, senderDomain: "shop.example", kind: "marketing", paused: false }] } });
  assert.deepEqual(await forgetRule(OWNER, RULE.toUpperCase(), PAGE_ON, withStore), { status: 200, body: { ok: true } });
  assert.deepEqual(calls.at(-1), ["revoke", RULE], "the id is normalised before the query");
  const before = calls.length;
  assert.equal((await forgetRule(OWNER, "1; DROP TABLE x", PAGE_ON, withStore)).status, 404);
  assert.equal((await forgetRule(OWNER, "", PAGE_ON, withStore)).status, 404);
  assert.equal(calls.length, before, "a malformed id never reaches the database");
  assert.equal((await forgetRule(OWNER, RULE, PAGE_ON, store([], 0).withStore)).status, 404, "already forgotten or someone else's");
});

test("People names: a mailbox reads as a person, a role mailbox or an organisation as the organisation", () => {
  assert.equal(nameFromAddress("maya.chen@studio.example"), "Maya Chen");
  assert.equal(nameFromAddress("jean-luc_picard@fleet.example"), "Jean Luc Picard");
  assert.equal(nameFromAddress("maya+shop@studio.example"), "Maya");
  assert.equal(nameFromAddress("no-reply@service.ryanairemail.com"), "Ryanair");
  assert.equal(nameFromAddress("info@caldera-bank.example"), "Caldera Bank");
  assert.equal(nameFromAddress("12345@caldera-bank.example"), "Caldera Bank");
  assert.equal(nameFromAddress("maya.chen@caldera-bank.example", true), "Caldera Bank");
});

test("People rows get a name: the learned From name first, then a known person's name, then the address", async () => {
  const sys = build(); arrive(sys, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean));
  const stranger = "dana.oak@elsewhere.example";
  let rows = withThreads(sys, [{ address: MARTA, replies: 1, usualHours: 2 }, { address: stranger, replies: 1, usualHours: null }]);
  assert.equal(rows[0]!.name, "Marta Vidal", "a seeded person's own name");
  assert.equal(rows[1]!.name, "Dana Oak", "an unknown address reads as a name");
  assert.ok(rows.every((r) => "ref" in r && Array.isArray(r.threads)), "everything else is kept");
  // senderNames learns Iker's From name (scripted Gmail): People then shows that name, for this user only.
  assert.equal(cachedName(SESSION, IKER), null);
  await senderNames(SESSION as never, sys, [main(sys).id], { headers: async (_u, _a, ids) => ids.map((id) => ({ id, fromName: "Iker Soto-Ruiz", fromEmail: IKER })) });
  assert.equal(cachedName(SESSION, IKER.toUpperCase()), "Iker Soto-Ruiz");
  assert.equal(cachedName({ tenantId: "t-syn", userId: "someone-else" }, IKER), null, "the cache is per user");
  assert.equal(cachedName(SESSION, IKER, Date.now() + 25 * 3_600_000), null, "a day-old name has expired");
  rows = withThreads(sys, [{ address: IKER, replies: 1, usualHours: 1 }]);
  assert.equal(rows[0]!.name, "Iker Soto-Ruiz");
});

test("card promise: present only where the owner made an open commitment, as its label and never message text", () => {
  const sys = build(); arrive(sys, [...SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean), UNRELATED]);
  const mine = projectSituation(sys, SESSION, main(sys).id)!;
  // "Sam will confirm the migration date" (m2, from Iker) is a commitment the owner made.
  assert.ok(mine.promise, "the owner's promise is on the card");
  assert.equal(typeof mine.promise!.what, "string");
  assert.ok(mine.promise!.what.length > 0 && mine.promise!.what.length <= 160);
  assert.ok(!Object.values(OBJECTS).some((o) => o.body && o.body.includes(mine.promise!.what) && mine.promise!.what.split(" ").length > 3), "a label, not a sentence lifted from a body");
  assert.ok(mine.promise!.due === null || /^\d{4}-\d{2}-\d{2}$/.test(mine.promise!.due));
  assert.equal(mine.projectionVersion, 1, "the card version is unchanged");
  const others = projectCanvas(sys, SESSION).situations.filter((c) => c.situationId !== mine.situationId);
  assert.ok(others.length > 0);
  for (const c of others) assert.ok(!("promise" in c), `no promise field on ${c.situationId}`);
});
