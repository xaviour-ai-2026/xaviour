/**
 * Brief phase 5 wiring: the page aggregation of the header scan, the private-address guard, the unsubscribe decision
 * path (one request at most, outcome recorded, never sent to an unsafe address), the switch, and migration 0027.
 * Gmail, DNS, the POST and the database are scripted; nothing leaves the machine.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { aggregatePage, isPrivateAddress, people, peopleFrom, tidyOn, unsubscribe, type UnsubscribeDeps } from "../../../apps/web/server/vnext/tidyWaiting.ts";

const me = "owner@example.com";
const msg = (id: string, threadId: string, from: string, to: string[], at: string, unsub = false) => ({
  id, threadId, from, to, at, sentByMe: from === me,
  listUnsubscribe: unsub ? "<https://news.shop.example/u?t=1>" : "", listUnsubscribePost: unsub ? "List-Unsubscribe=One-Click" : "", authenticationResults: unsub ? "dkim=pass" : "",
});

test("one page gives reply times and one-click offers per sender domain, newest message kept", () => {
  const { latencies, offers } = aggregatePage([
    msg("a", "t1", me, ["sam@client.example"], "2026-11-01T09:00:00Z"), msg("b", "t1", "sam@client.example", [me], "2026-11-01T12:00:00Z"),
    msg("c", "t2", "news@mail.shop.example", [me], "2026-10-01T09:00:00Z", true), msg("d", "t3", "deals@shop.example", [me], "2026-11-05T09:00:00Z", true),
    msg("e", "t4", "info@other.example", [me], "2026-11-05T09:00:00Z"),
  ]);
  assert.deepEqual(latencies.get("sam@client.example"), [3]);
  assert.deepEqual(offers.get("shop.example"), { latestId: "d", latestAt: "2026-11-05T09:00:00Z", count: 2 });
  assert.equal(offers.has("other.example"), false, "no one-click header, no offer");
});

test("private, loopback, link-local and shared addresses are refused", () => {
  for (const ip of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "172.20.0.1", "192.168.1.1", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:10.0.0.1"]) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ["93.184.216.34", "2606:2800:220:1::"]) assert.equal(isPrivateAddress(ip), false, ip);
});

const user = { tenantId: "t1", userId: "u1" } as never;
const on = { XAVIOUR_VNEXT_RECONCILE_USER: "t1:u1", XAVIOUR_VNEXT_BRIEF_TIDY: "on" };
function fakeDb(row: unknown) {
  const updates: unknown[][] = [];
  const db = (async (_u: unknown, fn: (c: { client: { query: (q: string, p?: unknown[]) => Promise<{ rows: unknown[] }> } }) => Promise<unknown>) => fn({ client: { query: async (q: string, p?: unknown[]) => {
    if (q.includes("to_regclass")) return { rows: [{ present: true }] };
    if (q.startsWith("SELECT google_account_id")) return { rows: row ? [row] : [] };
    if (q.startsWith("UPDATE")) updates.push(p ?? []);
    return { rows: [] };
  } } })) as never;
  return { db, updates };
}
const headers = { listUnsubscribe: "<https://news.shop.example/u?t=1>", listUnsubscribePost: "List-Unsubscribe=One-Click", authenticationResults: "dkim=pass" };
function deps(over: Partial<UnsubscribeDeps> = {}) {
  const posts: string[] = [];
  const d: UnsubscribeDeps = { headers: async () => headers, resolve: async () => ["93.184.216.34"], post: async (u) => { posts.push(u); return 200; }, ...over };
  return { d, posts };
}
const row = { google_account_id: "acc-1", latest_message_id: "m1" };

test("one tap: re-checked, sent once, outcome recorded", async () => {
  const { db, updates } = fakeDb(row); const { d, posts } = deps();
  const r = await unsubscribe(user, "shop.example", on, d, db);
  assert.deepEqual(r.body, { outcome: "sent", httpStatus: 200 });
  assert.deepEqual(posts, ["https://news.shop.example/u?t=1"]);
  assert.deepEqual(updates[0]?.slice(2), ["shop.example", "sent", 200]);
});

test("nothing is sent when the offer is gone, the address resolves privately, or the switch is off", async () => {
  { const { db, updates } = fakeDb(row); const { d, posts } = deps({ headers: async () => ({ ...headers, authenticationResults: "dkim=fail" }) });
    assert.equal(((await unsubscribe(user, "shop.example", on, d, db)).body as { outcome: string }).outcome, "no_longer_offered"); assert.equal(posts.length, 0); assert.equal(updates.length, 1); }
  { const { db } = fakeDb(row); const { d, posts } = deps({ resolve: async () => ["93.184.216.34", "10.0.0.7"] });
    assert.equal(((await unsubscribe(user, "shop.example", on, d, db)).body as { outcome: string }).outcome, "unsafe_address"); assert.equal(posts.length, 0); }
  { const { db } = fakeDb(row); const { d, posts } = deps();
    assert.equal((await unsubscribe({ tenantId: "t1", userId: "other" } as never, "shop.example", on, d, db)).status, 404);
    assert.equal((await unsubscribe(user, "shop.example", { ...on, XAVIOUR_VNEXT_BRIEF_TIDY: "off" }, d, db)).status, 404);
    assert.equal((await unsubscribe(user, "not a domain", on, d, db)).status, 404); assert.equal(posts.length, 0); }
  { const { db } = fakeDb(null); const { d, posts } = deps(); assert.equal((await unsubscribe(user, "unknown.example", on, d, db)).status, 404); assert.equal(posts.length, 0); }
});

test("a refusal, a timeout and a network failure are recorded as such", async () => {
  { const { db } = fakeDb(row); const { d } = deps({ post: async () => 302 }); assert.deepEqual((await unsubscribe(user, "shop.example", on, d, db)).body, { outcome: "refused_by_sender", httpStatus: 302 }); }
  { const { db } = fakeDb(row); const { d } = deps({ post: async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); } }); assert.equal(((await unsubscribe(user, "shop.example", on, d, db)).body as { outcome: string }).outcome, "timeout"); }
  { const { db } = fakeDb(row); const { d } = deps({ post: async () => { throw new TypeError("fetch failed"); } }); assert.equal(((await unsubscribe(user, "shop.example", on, d, db)).body as { outcome: string }).outcome, "network_error"); }
});

test("the switch needs the pilot pair and XAVIOUR_VNEXT_BRIEF_TIDY=on exactly", () => {
  assert.equal(tidyOn({ tenantId: "t1", userId: "u1" }, on), true);
  assert.equal(tidyOn({ tenantId: "t1", userId: "u1" }, { ...on, XAVIOUR_VNEXT_BRIEF_TIDY: "true" }), false);
});

test("migration 0027: no unsubscribe address column, row security, no DELETE, outcomes match the code", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sql = readFileSync(path.resolve(here, "..", "..", "..", "apps", "web", "db", "migrations", "0027_vnext_tidy_waiting.sql"), "utf8");
  const statements = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  assert.doesNotMatch(statements, /\burl\b|subject|body/i);
  assert.match(statements, /FORCE ROW LEVEL SECURITY/);
  assert.doesNotMatch(statements, /GRANT[^;]*DELETE/);
  const m = /outcome IN \(([^)]*)\)/.exec(statements);
  assert.deepEqual([...m![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort(), ["network_error", "no_longer_offered", "refused_by_sender", "sent", "timeout", "unsafe_address"]);
});

test("People: most replies first, a usual time only from three replies, bounded; off without the switch", async () => {
  const got = peopleFrom(new Map([["b@x.example", [2, 4]], ["a@x.example", [1, 3, 5, 100]], ["c@x.example", [6, 7, 8]]]), 2);
  assert.deepEqual(got, [{ address: "a@x.example", replies: 4, usualHours: 4 }, { address: "c@x.example", replies: 3, usualHours: 7 }]);
  assert.equal(peopleFrom(new Map([["b@x.example", [2, 4]]]))[0]!.usualHours, null, "two replies are too few for a usual time");
  const off = await people({ tenantId: "t", userId: "u" } as never, {});
  assert.equal(off.status, 404);
});
