/**
 * The read-only Sent lookup (src/sentLookup.ts, recovery 2026-11-05): which senders are asked about (ambiguous people
 * only), the per-run cap, the cache (hit, miss, the "never" TTL, "wrote" kept), the failure path (nothing cached, the
 * address stays "unknown", never "first contact"), the adapter's one read-only request, and that nothing on the read
 * path (projection, API, app routes other than ingest) can ever start a lookup.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { handle } from "../src/api/handler.ts";
import { projectCanvas } from "../src/clientProjection.ts";
import { GmailAdapter, type MessageMetadata } from "../src/connectors/gmailAdapter.ts";
import { HttpGmailReadTransport, type RequestLogEntry } from "../src/connectors/gmailTransport.ts";
import { relationshipOf } from "../src/engagement.ts";
import { processPending } from "../src/orchestrator.ts";
import { MAX_SENT_LOOKUPS_PER_RUN, NEGATIVE_TTL_MS, runSentLookups, SentHistory, sentLookupCandidates } from "../src/sentLookup.ts";
import { prepare } from "../src/shadow/intake.ts";
import { classifyMetadata } from "../src/shadow/prefilter.ts";
import { createSystem, type Sys } from "../src/system.ts";
import { HOUR } from "../src/util.ts";
import { ScriptedFetch } from "./gmailFixtures.ts";

const SESSION = { tenantId: "t-sl", userId: "u-sl" };
const SELF = "sam@syncorp.example", NOW = "2026-11-05T09:00:00.000Z", DAY = 24 * HOUR;
const here = path.dirname(fileURLToPath(import.meta.url));

/** A mailbox with `n` ambiguous senders (one human message each), plus mail that must never be looked up. */
function mailbox(n: number): Sys {
  const sys = createSystem({ now: NOW, session: SESSION, selfIdentity: SELF, accounts: [{ accountId: "acc", source: "gmail" }] });
  sys.graph.add("Sam", "person", [SELF], "self", "seed");
  sys.graph.add("Marta", "person", ["marta@caldera.example"], "customer", "seed");
  sys.sentHistory = new SentHistory();
  const mail = (id: string, from: string, category: string, hoursAgo: number, to = [SELF]) => {
    sys.provider.put({ objectId: id, source: "gmail", accountId: "acc", containerId: `t-${id}`, kind: "message", author: from, participants: [from, ...to], title: `Subject ${id}`, body: "Hello.", occurredAt: new Date(Date.parse(NOW) - hoursAgo * HOUR).toISOString() });
    const e = sys.provider.toEvent(id); prepare(sys, e, category); sys.log.ingest(e);
  };
  for (let i = 0; i < n; i++) mail(`p${i}`, `person${i}@org${i}.example`, "human", i + 1); // newest first: person0
  mail("bot", "no-reply@shop.example", "notification", 1);          // machine mail
  mail("colleague", "iker@syncorp.example", "human", 1);              // the user's own organisation
  mail("customer", "marta@caldera.example", "human", 1);              // a relationship Xaviour holds
  mail("sent", SELF, "sent", 2, ["known@written.example"]);            // the user wrote to them in the synced window
  mail("known", "known@written.example", "human", 1);
  mail("news", "news@trailfolk.example", "newsletter", 30);           // an organisation that only sends machine mail...
  mail("lena", "lena@trailfolk.example", "human", 1);                 // ...and its personal-looking broadcast
  mail("old", "old@archive.example", "human", 100 * 24);              // older than the lookup window (90 days)
  mail("odd", "a b@weird.example", "human", 1);                       // not a plain address: never put into a query
  processPending(sys);
  return sys;
}

test("SL1 candidates: ambiguous people only, newest first; never machines, colleagues, contacts, recent correspondents, broadcasts, old or odd addresses", () => {
  const sys = mailbox(3);
  assert.deepEqual(sentLookupCandidates(sys), ["person0@org0.example", "person1@org1.example", "person2@org2.example"]);
  assert.deepEqual(["iker@syncorp.example", "marta@caldera.example", "known@written.example"].map((a) => relationshipOf(sys, a)), ["same_org", "contact", "recent"]);
  // No cache in this build (demo, corpus, a database without 0022): nothing is a candidate and nobody is "unknown".
  delete sys.sentHistory;
  assert.deepEqual([sentLookupCandidates(sys), relationshipOf(sys, "person0@org0.example")], [[], "none"]);
});

test("SL2 the per-run cap; a cache hit is never asked again; a miss is asked once", async () => {
  const sys = mailbox(12);
  const asked: string[] = [];
  const lookup = async (a: string) => { asked.push(a); return a === "person3@org3.example"; };
  const r1 = await runSentLookups(sys, lookup);
  assert.equal(MAX_SENT_LOOKUPS_PER_RUN, 10);
  assert.deepEqual([r1.candidates, r1.checked.length, asked.length, r1.failed], [12, 10, 10, 0]);
  const r2 = await runSentLookups(sys, lookup);
  assert.deepEqual([r2.candidates, r2.checked.length, asked.length], [2, 2, 12], "only the two not yet cached");
  assert.equal(new Set(asked).size, 12, "nobody asked twice");
  const r3 = await runSentLookups(sys, lookup);
  assert.deepEqual([r3.candidates, asked.length], [0, 12], "all cached: no request at all");
  assert.deepEqual([relationshipOf(sys, "person3@org3.example"), relationshipOf(sys, "person4@org4.example")], ["history", "none"]);
  assert.equal((await runSentLookups(mailbox(5), lookup, { max: 2 })).checked.length, 2, "the cap is a parameter");
});

test("SL3 TTL: 'never' is re-asked after a week (and reads 'unknown' meanwhile); 'wrote' is kept", async () => {
  const sys = mailbox(2);
  await runSentLookups(sys, async (a) => a === "person0@org0.example");
  assert.deepEqual(sentLookupCandidates(sys), []);
  sys.clock.advance(NEGATIVE_TTL_MS + HOUR);
  sys.leases.renew("acc", "gmail");
  assert.deepEqual([relationshipOf(sys, "person0@org0.example"), relationshipOf(sys, "person1@org1.example")], ["history", "unknown"]);
  assert.deepEqual(sentLookupCandidates(sys), ["person1@org1.example"], "only the expired 'never'");
  const h = new SentHistory([{ address: "x@y.example", wrote: true, checkedAt: "2025-01-01T00:00:00.000Z" }, { address: "n@y.example", wrote: false, checkedAt: NOW }]);
  assert.deepEqual([h.basisOf("X@Y.example", Date.parse(NOW)), h.basisOf("n@y.example", Date.parse(NOW) + 6 * DAY), h.basisOf("n@y.example", Date.parse(NOW) + 8 * DAY), h.basisOf("z@y.example", Date.parse(NOW))], ["history", "none", "unknown", "unknown"]);
});

test("SL4 failure: the run stops at the first failed lookup, caches nothing for it, and the sender reads 'uncertain', never 'first contact'", async () => {
  const sys = mailbox(4);
  let calls = 0;
  const r = await runSentLookups(sys, async () => { if (++calls === 2) throw new Error("rate_limited"); return false; });
  assert.deepEqual([r.checked.map((x) => x.address), r.failed, calls], [["person0@org0.example"], 1, 2]);
  assert.equal(relationshipOf(sys, "person1@org1.example"), "unknown");
  assert.ok(sentLookupCandidates(sys).includes("person1@org1.example"), "asked again on a later run");
  // The card: Xaviour could not check. Its ask is not drafted and never called a first message.
  const ask = { asks: [{ topics: [], what: "Check the contract", dueStated: false }], commitments: [], facts: [], answers: [], partyClaims: [] };
  sys.model.extract = () => ask;
  sys.provider.put({ objectId: "q", source: "gmail", accountId: "acc", containerId: "t-q", kind: "message", author: "person1@org1.example", participants: ["person1@org1.example", SELF], title: "Contract", body: "Could you check the contract?", occurredAt: NOW });
  const e = sys.provider.toEvent("q"); prepare(sys, e, "human"); sys.log.ingest(e); processPending(sys);
  sys.leases.renew("acc", "gmail");
  const c = projectCanvas(sys, SESSION).situations.find((x) => x.title === "Contract")!;
  assert.deepEqual([c.engagement, c.relationship, c.draft.why, c.candidateSection], ["uncertain", { basis: "unknown" }, "RELATIONSHIP_UNKNOWN", "DECIDE"]);
  assert.doesNotMatch(c.recommendation.move, /first|never/i);
});

test("SL5 never on page render: projecting the canvas, a card and its detail asks nothing; only ingest wires the lookup", async () => {
  const sys = mailbox(3);
  let calls = 0;
  const spy = async () => { calls++; return true; };
  // Read paths, with a lookup available in scope: none of them takes one.
  projectCanvas(sys, SESSION);
  const list = handle(sys, SESSION, "GET", "/api/vnext/situations", null).body as { situations: { situationId: string }[] };
  for (const s of list.situations) handle(sys, SESSION, "GET", `/api/vnext/situations/${s.situationId}`, null);
  assert.equal(calls, 0);
  await runSentLookups(sys, spy);
  assert.equal(calls, 3, "the spy works: only the ingest-time runner calls it");
  // Statically: no read-path module refers to the runner or the adapter call; in apps/web only the ingest run does.
  const src = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => [f, readFileSync(path.join(dir, f), "utf8")] as const);
  for (const [f, text] of [...src(path.join(here, "../src/api")), ["clientProjection.ts", readFileSync(path.join(here, "../src/clientProjection.ts"), "utf8")] as const, ["engagement.ts", readFileSync(path.join(here, "../src/engagement.ts"), "utf8")] as const])
    assert.doesNotMatch(text.replace(/sentLookupCandidates/g, ""), /runSentLookups|sentToAddress/, f);
  const app = src(path.join(here, "../../apps/web/server/vnext")).filter(([, t]) => /sentToAddress|runSentLookups/.test(t)).map(([f]) => f);
  assert.deepEqual(app, ["ingest.ts"]);
});

test("SL6 the adapter's lookup: one GET /messages listing ids only, maxResults 1, logged without the address", async () => {
  const fetch = new ScriptedFetch({ "/messages": [{ status: 200, body: { messages: [{ id: "x1", threadId: "t1" }] } }, { status: 200, body: { resultSizeEstimate: 0 } }] });
  const log: RequestLogEntry[] = [];
  const transport = new HttpGmailReadTransport({ token: async () => "tok", fetchImpl: fetch.fetch, log, sleep: async () => {} });
  const adapter = new GmailAdapter(transport, { tenantId: "t", userId: "u", accountId: "a", selfEmail: SELF, classify: classifyMetadata as (m: MessageMetadata) => string });
  assert.equal(await adapter.sentToAddress("nora@harbourline.example"), true);
  assert.equal(await adapter.sentToAddress("tom@growthly.example"), false);
  const u = new URL(fetch.calls[0]!.url);
  assert.deepEqual([u.pathname.endsWith("/messages"), u.searchParams.get("q"), u.searchParams.get("maxResults"), fetch.calls[0]!.init.method], [true, "in:sent to:nora@harbourline.example", "1", undefined]);
  assert.deepEqual(log.map((l) => [l.method, l.path]), [["GET", "/messages"], ["GET", "/messages"]]);
  assert.ok(!JSON.stringify(log).includes("harbourline"), "no address in the request log");
});
