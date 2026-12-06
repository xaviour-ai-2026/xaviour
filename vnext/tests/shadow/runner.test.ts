/**
 * Phase 3A shadow runner tests. Run with the loader hooks (`npm run test:shadow`): the pre-filter imports two
 * regex modules of the application, and the Postgres test needs the local database (it is skipped, loudly,
 * when the database is not reachable; everything it writes is rolled back).
 * No network, no credentials, no model: readings come from the slice's stub, bodies from recorded fixtures.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { GmailAdapter, type MessageMetadata } from "../../src/connectors/gmailAdapter.ts";
import { HttpGmailReadTransport, type RequestLogEntry } from "../../src/connectors/gmailTransport.ts";
import { StubModel } from "../../src/stubModel.ts";
import { MemoryShadowStore } from "../../src/shadow/memoryStore.ts";
import { ModelBudget, parseExtractOutput } from "../../src/shadow/modelRouter.ts";
import { classifyMetadata } from "../../src/shadow/prefilter.ts";
import { runOnce, type Reader } from "../../src/shadow/runner.ts";
import { fullPath, gmailMessage, historyPage, historyPath, listPath, MAILBOX, MARTA, metadataScript, metaPath, ScriptedFetch, SELF, type Script } from "../gmailFixtures.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const SESSION = { tenantId: "t-syn", userId: "u-sam" };
const classify = classifyMetadata as (m: MessageMetadata) => string;

function live(script: Script, store: MemoryShadowStore, read?: Reader, now = () => "2026-10-02T10:00:00.000Z") {
  const fetch = new ScriptedFetch(script);
  const requestLog: RequestLogEntry[] = [];
  const transport = new HttpGmailReadTransport({ token: async () => "tok-synthetic", fetchImpl: fetch.fetch, log: requestLog, sleep: async () => {}, now });
  const adapter = new GmailAdapter(transport, { tenantId: SESSION.tenantId, userId: SESSION.userId, accountId: "acc-syn", selfEmail: SELF, classify, now });
  const stub = new StubModel();
  const reader: Reader = read ?? (async (text, tokens) => ({ out: stub.extract(text, tokens), usage: { modelClass: "small", modelId: "stub", purpose: "comm.understand", inputTokens: 10, outputTokens: 5, costUsd: 0.0001, latencyMs: 1, outcome: "ok" } }));
  return { run: () => runOnce({ session: SESSION, accountId: "acc-syn", selfEmail: SELF, adapter, requestLog, store, read: reader, now }), fetch, requestLog, stub };
}
const firstPull = (): Script => {
  const s: Script = { "/profile": [{ status: 200, body: { emailAddress: SELF, historyId: "5000" } }], [listPath()]: [{ status: 200, body: { messages: MAILBOX.map((m) => ({ id: m.id })) } }], ...metadataScript(MAILBOX) };
  for (const m of MAILBOX) s[fullPath(m.id)] = [{ status: 200, body: gmailMessage(m, "full") }];
  return s;
};

test("3A-1 one pull end to end: events, readings, Situations, lease, cursor, content-free persistence", async () => {
  const store = new MemoryShadowStore();
  const { run, fetch } = live(firstPull(), store);
  const r = await run();
  assert.equal(r.outcome, "ok");
  assert.deepEqual(r.cursor.after, { historyId: "5000", backfillPageToken: null, backfillComplete: true });
  assert.ok(r.lease.live);
  assert.deepEqual(r.events, { pulled: 4, accepted: 4, duplicates: 0, deleted: 0, byCategory: { human: 2, promo: 1, sent: 1 }, replayed: 0 });
  assert.equal(r.readings.attempted, 3, "human and sent messages get a body; the promo does not");
  assert.equal(r.model.calls, 3);
  assert.equal(r.requests.byPath["/messages/{id}"], 4 + 3, "four metadata reads, three bodies");
  const main = r.situations.find((s) => s.title.includes("REQ-4471"))!;
  assert.deepEqual([main.state, main.cause, main.events], ["resolved", "ANSWERED_BY_USER_ELSEWHERE", 3], "the user's own reply settled the customer's ask");
  assert.equal(r.situations.find((s) => s.title === "Your weekly deals")!.state, "watching");
  assert.equal(r.storedDataAudit.bodyLikeStrings + r.storedDataAudit.secretPatternHits + r.storedDataAudit.labelsOver160 + r.storedDataAudit.recipientsInLogs, 0);
  // Nothing persisted carries a body, and the request log carries no address, id or query.
  const dump = JSON.stringify(store.dump());
  assert.doesNotMatch(dump, /ZXCANARY|ahead of the review call|stored in Frankfurt \(EU\) and/, "no sentence of a body is persisted (a typed fact label such as 'Data location: Frankfurt (EU)' is allowed)");
  assert.ok(store.requestLog.every((l) => l.method === "GET" && !/@|\?|m1|th1/.test(l.path)));
  assert.ok(store.modelUsage.every((u) => !("text" in u) && !("prompt" in u)));
  assert.ok(fetch.calls.every((c) => c.init.method === undefined), "every provider call is a GET");
  assert.equal(store.events.filter((e) => e.processedAt).length, 4);
});

test("3A-1 restart is a replay: a second run re-reads nothing, asks no model, and sees the same Situations; new mail continues from the cursor", async () => {
  const store = new MemoryShadowStore();
  const first = await live(firstPull(), store).run();
  // Second process: same store, history has one new customer message with a question.
  const later = { id: "m3", threadId: "th1", from: `Marta Vidal <${MARTA}>`, to: [SELF], subject: "Re: Data residency question REQ-4471", at: "2026-10-01T09:30:00.000Z", messageId: "<m3@caldera>", inReplyTo: "<s1@syncorp>", body: "Thanks Sam. Could you also confirm when the archive migration completes? ZXCANARY99." };
  const script: Script = { [historyPath("5000")]: [{ status: 200, body: historyPage(["m3"], "5001") }], ...metadataScript([later]), [fullPath("m3")]: [{ status: 200, body: gmailMessage(later, "full") }] };
  const second = live(script, store);
  const r = await second.run();
  assert.equal(r.events.replayed, 4, "the four stored events were replayed");
  assert.equal(r.readings.attempted, 1, "only the new message was read");
  assert.equal(second.stub.calls, 1, "the replay asked no model");
  assert.equal(r.cursor.before.historyId, "5000"); assert.equal(r.cursor.after.historyId, "5001");
  const main = r.situations.find((s) => s.title.includes("REQ-4471"))!;
  assert.equal(main.id, first.situations.find((s) => s.title.includes("REQ-4471"))!.id, "replay reproduces the same Situation id");
  assert.deepEqual([main.state, main.cause, main.events], ["needs_user", "DECISION_NEEDED", 4], "the new ask reopened it");
  assert.equal(r.canvas.status, "NEEDS_YOU");
  // A third run with nothing new: pure replay, still NEEDS_YOU, no reads.
  const third = live({ [historyPath("5001")]: [{ status: 200, body: { history: [], historyId: "5001" } }] }, store);
  const r3 = await third.run();
  assert.deepEqual([r3.events.replayed, r3.readings.attempted, third.stub.calls, r3.canvas.status], [5, 0, 0, "NEEDS_YOU"]);
});

test("3A-1 replay keeps event ids beyond nine events (ids are ordered by number, not as text)", async () => {
  const many = Array.from({ length: 14 }, (_, i) => ({ id: `k${i}`, threadId: `tk${i}`, from: `P${i} Q <p${i}@ext.example>`, to: [SELF], subject: `Note ${i}`, at: `2026-10-01T08:${String(i).padStart(2, "0")}:00.000Z`, body: `FYI item ${i}.` }));
  const script: Script = { "/profile": [{ status: 200, body: { emailAddress: SELF, historyId: "5000" } }], [listPath()]: [{ status: 200, body: { messages: many.map((m) => ({ id: m.id })) } }], ...metadataScript(many) };
  for (const m of many) script[fullPath(m.id)] = [{ status: 200, body: gmailMessage(m, "full") }];
  const store = new MemoryShadowStore();
  const first = await live(script, store).run();
  assert.equal(first.events.accepted, 14);
  const again = await live({ [historyPath("5000")]: [{ status: 200, body: { history: [], historyId: "5000" } }] }, store).run();
  assert.equal(again.events.replayed, 14);
  assert.deepEqual(again.situations.map((s) => s.id).sort(), first.situations.map((s) => s.id).sort());
});

test("3A-1 failures are outcomes: a transient pull ends the lease and advances nothing; a model miss is 'not understood', never quiet; the daily cap refuses calls", async () => {
  const store = new MemoryShadowStore();
  await live(firstPull(), store).run();
  const down = live({ [historyPath("5000")]: [{ status: 503, body: {} }] }, store);
  const r = await down.run();
  assert.deepEqual([r.outcome, r.lease.live, r.lease.lastError, r.cursor.after.historyId], ["transient_failure", false, "unreachable", "5000"]);
  assert.equal(store.cursor.lastError, "transient_failure");

  // A reader that fails: the message is marked not understood, the Situation is NEEDS_YOU, and the next run retries it.
  const s2 = new MemoryShadowStore();
  const failing = live(firstPull(), s2, async () => ({ out: { failed: "timeout" } }));
  const rf = await failing.run();
  assert.equal(rf.readings.failed, 3);
  const main = rf.situations.find((s) => s.title.includes("REQ-4471"))!;
  assert.deepEqual([main.state, main.cause, main.understanding], ["needs_user", "NOT_FULLY_UNDERSTOOD", "partial"]);
  assert.equal(rf.canvas.status, "NEEDS_YOU", JSON.stringify({ canvas: rf.canvas, lease: rf.lease, situations: rf.situations }));
  const retry = live({ [historyPath("5000")]: [{ status: 200, body: { history: [], historyId: "5000" } }], ...Object.fromEntries(MAILBOX.map((m) => [fullPath(m.id), [{ status: 200, body: gmailMessage(m, "full") }]])) }, s2);
  const rr = await retry.run();
  assert.equal(rr.readings.attempted, 3, "still-unread messages are read again on the next pull");
  assert.equal(rr.situations.find((s) => s.title.includes("REQ-4471"))!.understanding, "full");

  // A reading the router could not parse: the run does not crash; the message is "not understood".
  const s3 = new MemoryShadowStore();
  const garbled = await live(firstPull(), s3, async () => ({ out: { asks: "refused" } as never })).run();
  assert.equal(garbled.readings.unsafe, 3);
  assert.equal(garbled.canvas.status, "NEEDS_YOU");

  // Budget: the daily cap is hard; a refused call is recorded as such and the message is not understood.
  const budget = new ModelBudget({ dailyCapUsd: 1, spentTodayUsd: 0.999 });
  assert.throws(() => budget.reserve("eu.anthropic.claude-sonnet-4-5-20250929-v1:0", 4000, 400), /daily cap/);
  const ok = new ModelBudget({ dailyCapUsd: 1, spentTodayUsd: 0, runCapUsd: 0.01 });
  ok.reserve("eu.anthropic.claude-haiku-4-5-20251001-v1:0", 2000, 300); ok.settle(0.004);
  assert.throws(() => ok.reserve("eu.anthropic.claude-haiku-4-5-20251001-v1:0", 20000, 300), /run cap/);
});

test("3A-1 model output is validated field by field with explicit checks, and the reading cache translates pseudonyms positionally", () => {
  const tokens = ["PERSON_8", "PERSON_9"];
  assert.equal(parseExtractOutput("not json", tokens), null);
  assert.equal(parseExtractOutput('{"asks":[{"what":""}]}', tokens), null, "an empty label refuses the reading");
  assert.equal(parseExtractOutput('{"commitments":[{"ownerToken":"PERSON_77","what":"x"}]}', tokens), null, "an unknown token refuses the reading");
  const good = parseExtractOutput('Sure: {"asks":[{"topics":["timeline","bogus"],"what":"Confirm the migration date","dueStated":true}],"commitments":[{"ownerToken":"PERSON_9","topics":[],"what":"Send the deck"}],"facts":[{"topic":"data_location","text":"Data in Frankfurt","value":{"type":"place","value":"Frankfurt"}}],"answers":["pricing","nope"],"partyClaims":[{"token":"PERSON_8","cls":"my_company"}],"extra":1}', tokens)!;
  assert.deepEqual(good.asks, [{ topics: ["timeline"], what: "Confirm the migration date", dueStated: true }]);
  assert.deepEqual(good.answers, ["pricing"]);
  assert.deepEqual(good.partyClaims, [], "a model's party claims are never accepted from JSON");
  assert.equal(parseExtractOutput(`{"facts":[{"topic":"timeline","text":"${"x".repeat(161)}"}]}`, tokens), null);
});

test("3A-1 intake: a role address the pre-filter called human is a person; a machine local part is a machine; the user's confirmed address is self", async () => {
  const { prepare, seedSelf } = await import("../../src/shadow/intake.ts");
  const { createSystem } = await import("../../src/system.ts");
  const sys = createSystem({ now: "2026-10-02T10:00:00.000Z", session: SESSION, selfIdentity: SELF, accounts: [{ accountId: "acc-syn", source: "gmail" }] });
  assert.deepEqual(seedSelf(sys, SELF, ["sam.rivera@syncorp-other.example", "not-an-address"]), { added: ["sam.rivera@syncorp-other.example"], refused: ["not-an-address"] });
  const ev = (author: string) => ({ tenantId: "t-syn", userId: "u-sam", source: "gmail" as const, type: "message.received" as const, providerRef: { connector: "gmail" as const, accountId: "acc-syn", objectId: author, containerId: author, revision: "1" }, occurredAt: "2026-10-01T08:00:00.000Z", meta: { author, participants: [author, SELF], title: "Contract for signature", tokens: [], links: [], attachmentNames: [] } });
  assert.equal(prepare(sys, ev("support@vendor.example"), "human"), "person");
  assert.equal(prepare(sys, ev("info@vendor.example"), "human"), "person");
  assert.equal(prepare(sys, ev("testflight_no_reply@email.vendor.example"), "human"), "automated");
  assert.equal(prepare(sys, ev("anyone@vendor.example"), "notification"), "automated");
  // A confirmed address is the same party, but "self" as a SENDER needs the mailbox's own Sent mail.
  assert.equal(prepare(sys, ev("Sam.Rivera@syncorp-other.example"), "human"), "person");
  assert.equal(prepare(sys, { ...ev(SELF), type: "message.sent" as const }, "sent"), "self");
  // A notice forged "from" the user's own address is machine mail like any other: judged by its headers, never quiet.
  const forged = ev(SELF); forged.meta.title = "Security alert: your password was changed";
  assert.equal(prepare(sys, forged, "notification"), "automated");
  assert.equal((forged.meta as { descriptor?: Record<string, unknown> }).descriptor?.automated, true);
  assert.equal(sys.graph.classOf(sys.graph.selfId()), "self", "the self party is never re-classed");
  sys.leases.renew("acc-syn", "gmail");
  sys.log.ingest(forged);
  const { processPending } = await import("../../src/orchestrator.ts");
  const { canvas } = await import("../../src/projection.ts");
  processPending(sys);
  // A security alert is something to know: shown, never CLEAR, and no decision is claimed.
  assert.equal(canvas(sys, SESSION).status, "MUST_KNOW");
  assert.equal(sys.store.all(SESSION)[0]!.stateCause, "NOTICE_MUST_KNOW");
  assert.equal(prepare(sys, ev("sam+form@syncorp.example"), "human"), "person", "an unconfirmed sub-address is not the user");
});

test("3A-1 shadow boundary: the shadow never imports the Gmail client module, names no write helper, calls no Executor or Decision API", () => {
  const dir = path.resolve(here, "..", "..", "src", "shadow");
  const forbidden = /server\/google\/gmail|batchModifyLabels|ensureLabel|createDraft|sendDraft|gmailPost|fakeExecutor|decisionApi|\bdecide\(|executor\.|method\s*:(?!\s*"GET")|["'](POST|PUT|PATCH|DELETE)["']/;
  const allowedAppImports = /apps\/web\/server\/(google\/(accountContext|automatedSender)|vault\/index|pipeline\/semantics|ai\/budget)\.ts/;
  for (const f of readdirSync(dir)) {
    const src = readFileSync(path.join(dir, f), "utf8").split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/*")).join("\n");
    assert.doesNotMatch(src, forbidden, f);
    for (const m of src.matchAll(/apps\/web\/[\w/.-]+/g)) assert.match(m[0], allowedAppImports, `${f}: ${m[0]} is not an approved read-only import`);
  }
});

test("3A-1 pre-filter mirror agrees with the application's classifier on a sample", async () => {
  const app = await import("../../../apps/web/server/pipeline/indexer.ts");
  const sample: MessageMetadata[] = [
    { id: "a", threadId: "t", fromName: "Marta Vidal", fromEmail: "marta@caldera-bank.example", subject: "Data residency question", receivedAt: "", inInbox: true, unread: true, sentByMe: false, hasListUnsubscribe: false, isFromNoReply: false, labelIds: ["INBOX"] },
    { id: "b", threadId: "t", fromName: "Shop", fromEmail: "noreply@shop.example", subject: "Your weekly deals", receivedAt: "", inInbox: true, unread: true, sentByMe: false, hasListUnsubscribe: true, isFromNoReply: true, labelIds: ["CATEGORY_PROMOTIONS"] },
    { id: "c", threadId: "t", fromName: "Bank", fromEmail: "alerts@bank.example", subject: "Your subscription will renew on 5 November", receivedAt: "", inInbox: true, unread: true, sentByMe: false, hasListUnsubscribe: false, isFromNoReply: true, labelIds: [] },
    { id: "d", threadId: "t", fromName: "Airline", fromEmail: "booking@air.example", subject: "Your boarding pass", receivedAt: "", inInbox: true, unread: true, sentByMe: false, hasListUnsubscribe: false, isFromNoReply: false, labelIds: [] },
    { id: "e", threadId: "t", fromName: "Sam", fromEmail: SELF, subject: "Re: anything", receivedAt: "", inInbox: false, unread: false, sentByMe: true, hasListUnsubscribe: false, isFromNoReply: false, labelIds: ["SENT"] },
    { id: "f", threadId: "t", fromName: "Google", fromEmail: "no-reply@accounts.google.com", subject: "Security alert: new sign-in", receivedAt: "", inInbox: true, unread: true, sentByMe: false, hasListUnsubscribe: false, isFromNoReply: true, labelIds: ["CATEGORY_UPDATES"] },
    { id: "g", threadId: "t", fromName: "jo", fromEmail: "jo@yahoo.com", subject: "hi", receivedAt: "", inInbox: true, unread: true, sentByMe: false, hasListUnsubscribe: false, isFromNoReply: false, labelIds: ["CATEGORY_PERSONAL"] },
    { id: "h", threadId: "t", fromName: "Marta Reyes", fromEmail: "marta@reyes-studio.example", subject: "Invoice March — studio work", receivedAt: "", inInbox: true, unread: true, sentByMe: false, hasListUnsubscribe: false, isFromNoReply: false, labelIds: [] },
    { id: "i", threadId: "t", fromName: "billing", fromEmail: "billing@saas.example", subject: "Your invoice is ready", receivedAt: "", inInbox: true, unread: true, sentByMe: false, hasListUnsubscribe: false, isFromNoReply: false, labelIds: [] },
  ];
  for (const m of sample) assert.equal(classifyMetadata(m), app.classifyMetadata(m as never), m.id);
  // A person's invoice is a human message (read by the model, judged on its body); a machine's invoice stays a notification.
  assert.equal(classifyMetadata(sample.find((m) => m.id === "h")!), "human");
  assert.equal(classifyMetadata(sample.find((m) => m.id === "i")!), "notification");
});

test("3A-1 Postgres store round trip under row security, rolled back (skipped when the local database is unreachable)", async (t) => {
  const { ShadowDb } = await import("../../src/shadow/db.ts");
  const { ShadowStore, replay } = await import("../../src/shadow/store.ts");
  const db = new ShadowDb();
  const tenant = `t-vnext-test`, user = "u-vnext-test", account = "00000000-0000-4000-8000-00000000c0de";
  try { await db.enrolled(); } catch (e) { t.diagnostic(`SKIPPED: local database not reachable (${(e as Error).message})`); await db.end(); return; }
  try {
    // One transaction, rolled back at the end: a synthetic tenant, user and account row exist only inside it.
    await db.withTenant(tenant, user, async (c) => {
      await c.query("INSERT INTO tenants (id) VALUES ($1)", [tenant]);
      await c.query("INSERT INTO users (tenant_id, id) VALUES ($1,$2)", [tenant, user]);
      await c.query("INSERT INTO google_accounts (id, tenant_id, user_id, google_sub, email, granted_scopes, connected_at, oauth_client) VALUES ($1,$2,$3,'sub-test','sam@syncorp.example','{}',now(),'web')", [account, tenant, user]);
      await c.query("INSERT INTO vnext_shadow_enrollment (tenant_id, user_id, google_account_id) VALUES ($1,$2,$3)", [tenant, user, account]);
      const store = new ShadowStore(c, tenant, account);
      const fetch = new ScriptedFetch(firstPull());
      const requestLog: RequestLogEntry[] = [];
      const transport = new HttpGmailReadTransport({ token: async () => "tok", fetchImpl: fetch.fetch, log: requestLog, sleep: async () => {} });
      const adapter = new GmailAdapter(transport, { tenantId: tenant, userId: user, accountId: account, selfEmail: SELF, classify });
      const stub = new StubModel();
      const r = await runOnce({ session: { tenantId: tenant, userId: user }, accountId: account, selfEmail: SELF, adapter, requestLog, store, read: async (text, tokens) => ({ out: stub.extract(text, tokens) }) });
      assert.equal(r.events.accepted, 4);
      const counts = async (sql: string) => Number((await c.query(sql, [tenant])).rows[0].n);
      assert.equal(await counts("SELECT count(*) AS n FROM vnext_events WHERE tenant_id=$1"), 4);
      assert.equal(await counts("SELECT count(*) AS n FROM vnext_request_log WHERE tenant_id=$1 AND method='GET'"), requestLog.length);
      assert.equal(await counts("SELECT count(*) AS n FROM vnext_situations WHERE tenant_id=$1"), 2);
      assert.ok((await counts("SELECT count(*) AS n FROM vnext_items WHERE tenant_id=$1")) >= 4);
      // Content rule, in the database: no stored string carries a body or an address in the operational tables.
      const dump = JSON.stringify((await c.query("SELECT data FROM vnext_items WHERE tenant_id=$1 UNION ALL SELECT data FROM vnext_turns WHERE tenant_id=$1 UNION ALL SELECT data FROM vnext_situations WHERE tenant_id=$1", [tenant])).rows);
      assert.doesNotMatch(dump, /ZXCANARY|[\w.+-]+@[\w-]+\.[\w.]+/, "no body sentence and no address in items, turns or situations");
      // Reload and replay from Postgres alone reproduces the Situations.
      const [events, items] = await Promise.all([store.loadEvents(), store.loadItems()]);
      const { createSystem } = await import("../../src/system.ts");
      const { ReplayProvider, ReadingCacheModel } = await import("../../src/shadow/plumbing.ts");
      const sys = createSystem({ now: "2026-10-02T10:00:00.000Z", session: { tenantId: tenant, userId: user }, selfIdentity: SELF, accounts: [{ accountId: account, source: "gmail" }] });
      sys.graph.add(SELF, "person", [SELF], "self", "deterministic");
      sys.provider = new ReplayProvider(tenant, user, SELF); sys.model = new ReadingCacheModel();
      const rep = replay(sys, user, events, items);
      assert.equal(rep.ingested, 4);
      assert.equal(sys.store.all({ tenantId: tenant, userId: user }).length, 2);
      assert.equal((sys.model as InstanceType<typeof ReadingCacheModel>).calls, 0, "replay asked no model");
      // Item ids carry their event (Phase 3A-C fix): every stored row's content names the row's own event, and an
      // upsert that would land on another event's row is refused instead of overwriting it.
      assert.equal(await counts("SELECT count(*) AS n FROM vnext_items WHERE tenant_id=$1 AND kind <> '_outcome' AND data->>'eventId' <> event_id"), 0);
      const someItem = (await c.query("SELECT id, event_id FROM vnext_items WHERE tenant_id=$1 AND kind NOT IN ('_outcome','evidence') LIMIT 1", [tenant])).rows[0];
      assert.ok(someItem && someItem.id.startsWith(`${someItem.event_id}:`));
      const otherEvent = (await c.query("SELECT id FROM vnext_events WHERE tenant_id=$1 AND id <> $2 LIMIT 1", [tenant, someItem.event_id])).rows[0].id;
      await c.query("SAVEPOINT collide");
      await assert.rejects(store.saveItems(otherEvent, "r", "ok", [{ ...(items.find((x) => x.eventId === someItem.event_id)!.items[0]!), eventId: otherEvent } as never]), /another event/);
      await c.query("ROLLBACK TO SAVEPOINT collide");
      // A corrupted row (content of another event) is skipped on load, never trusted.
      await c.query("UPDATE vnext_items SET data = jsonb_set(data, '{eventId}', to_jsonb($2::text)) WHERE tenant_id=$1 AND id=$3", [tenant, otherEvent, someItem.id]);
      await store.loadItems();
      assert.equal(store.skippedItems, 1);
      // Another tenant sees nothing (RLS), even with the same statements.
      await c.query("SELECT set_config('app.tenant_id', 't-someone-else', true)");
      assert.equal(Number((await c.query("SELECT count(*) AS n FROM vnext_events")).rows[0].n), 0);
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
      // Purge removes every row of the account.
      const purged = await c.query("SELECT * FROM vnext_purge_account($1)", [account]);
      assert.ok(purged.rows.some((x: { tbl: string; removed: string }) => x.tbl === "vnext_events" && Number(x.removed) === 4));
      assert.equal(await counts("SELECT count(*) AS n FROM vnext_items WHERE tenant_id=$1"), 0, "items cascade with their events");
      throw new Error("ROLLBACK_ON_PURPOSE");
    });
  } catch (e) { if ((e as Error).message !== "ROLLBACK_ON_PURPOSE") throw e; }
  finally { await db.end(); }
});
