/**
 * Phase 3A-0: the Gmail adapter against recorded responses only. No network, no credentials, no real
 * mailbox. Each test is one of the validations the owner listed for this milestone.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EMPTY_CURSOR, GmailAdapter, type Cursor, type MessageMetadata } from "../src/connectors/gmailAdapter.ts";
import { endpointShape, GmailReadError, HttpGmailReadTransport, type RequestLogEntry } from "../src/connectors/gmailTransport.ts";
import { EventLog } from "../src/eventLog.ts";
import { Clock, Ids } from "../src/util.ts";
import { fullPath, gmailMessage, historyPage, historyPath, IKER, listPath, MAILBOX, MARTA, metadataScript, metaPath, ScriptedFetch, SELF, type Script } from "./gmailFixtures.ts";

/** A stand-in for the application's classifier: the adapter only needs a function of the header view. */
const classify = (m: MessageMetadata) => (m.sentByMe ? "sent" : m.hasListUnsubscribe || m.labelIds.includes("CATEGORY_PROMOTIONS") ? "promo" : m.isFromNoReply ? "notification" : "human");

function harness(script: Script, extra: Partial<ConstructorParameters<typeof GmailAdapter>[1]> = {}) {
  const fetch = new ScriptedFetch(script);
  const log: RequestLogEntry[] = [];
  const sleeps: number[] = [];
  const transport = new HttpGmailReadTransport({ token: async () => "tok-synthetic", fetchImpl: fetch.fetch, log, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5, now: () => "2026-10-02T10:00:00.000Z" });
  const adapter = new GmailAdapter(transport, { tenantId: "t-syn", userId: "u-sam", accountId: "acc-1", selfEmail: SELF, classify, now: () => "2026-10-02T10:00:00.000Z", ...extra });
  return { fetch, log, sleeps, adapter };
}
const PROFILE = { status: 200, body: { emailAddress: SELF, historyId: "5000" } };
const ANCHORED: Cursor = { historyId: "5000", backfillPageToken: null, backfillComplete: true };

test("3A-0 backfill pagination: first pull anchors the cursor and reads a bounded number of pages; later pulls resume from the page token", async () => {
  const ids = MAILBOX.map((m) => m.id);
  const { adapter, log } = harness({
    "/profile": [PROFILE],
    [listPath()]: [{ status: 200, body: { messages: ids.slice(0, 2).map((id) => ({ id })), nextPageToken: "p2" } }],
    [listPath("p2")]: [{ status: 200, body: { messages: ids.slice(2, 3).map((id) => ({ id })), nextPageToken: "p3" } }],
    [listPath("p3")]: [{ status: 200, body: { messages: ids.slice(3).map((id) => ({ id })) } }],
    ...metadataScript(MAILBOX),
  }, { maxBackfillPagesPerPull: 2 });
  const first = await adapter.pull(EMPTY_CURSOR);
  assert.equal(first.outcome, "backfilling");
  assert.deepEqual(first.cursor, { historyId: "5000", backfillPageToken: "p3", backfillComplete: false }, "anchored before the backfill, so nothing between anchor and backfill is lost");
  assert.equal(first.events.length, 3);
  assert.deepEqual(first.stats, { historyPages: 0, listPages: 2, metadataReads: 3, changed: 0, duplicatesDropped: 0 });
  const second = await adapter.pull(first.cursor);
  assert.equal(second.outcome, "ok");
  assert.deepEqual(second.cursor, ANCHORED);
  assert.equal(second.events.length, 1);
  assert.deepEqual(log.map((l) => l.path), ["/profile", "/messages", "/messages", "/messages/{id}", "/messages/{id}", "/messages/{id}", "/messages", "/messages/{id}"], "the log holds endpoint shapes only");
  assert.ok(log.every((l) => l.method === "GET" && !l.path.includes("?") && !/m1|th1|@/.test(l.path)));
});

test("3A-0 metadata headers: To, Cc, In-Reply-To and Message-ID become participants and reply references; sent vs received; category from the pre-filter", async () => {
  const { adapter } = harness({ [historyPath("5000")]: [{ status: 200, body: historyPage(MAILBOX.map((m) => m.id), "5010") }], ...metadataScript(MAILBOX) });
  const r = await adapter.pull(ANCHORED);
  assert.equal(r.outcome, "ok");
  const by = Object.fromEntries(r.events.map((e) => [e.event.providerRef.objectId, e]));
  assert.deepEqual(by.m1!.event.meta.participants, [MARTA, SELF, IKER]);
  assert.equal(by.m1!.event.type, "message.received");
  assert.equal(by.m1!.event.providerRef.containerId, "th1");
  assert.deepEqual(by.m1!.event.meta.tokens, ["REQ-4471"]);
  assert.equal(by.m2!.event.meta.replyTo, "m1", "In-Reply-To resolved to the Gmail id of the earlier message");
  assert.equal(by.s1!.event.type, "message.sent");
  assert.equal(by.s1!.event.meta.replyTo, "m2");
  assert.deepEqual([by.m1!.category, by.n1!.category, by.s1!.category], ["human", "promo", "sent"]);
  assert.equal(r.cursor.historyId, "5010");
  // Nothing from a body is in any event: metadata reads carry no body, and events have no field for one.
  assert.doesNotMatch(JSON.stringify(r.events), /ZXCANARY|Frankfurt/);
  // Revision does not change with labels: the same message re-delivered with a label change is the same event.
  const relabelled = { ...MAILBOX[0]!, labels: ["INBOX"] };
  assert.equal(adapter.toEvent(adapter.headersOf(gmailMessage(relabelled, "metadata") as never)).providerRef.revision, by.m1!.event.providerRef.revision);
});

test("3A-0 expired history cursor: a 404 on history re-anchors at the current profile and re-lists recent mail; it is not mistaken for a transient failure", async () => {
  const { adapter } = harness({
    [historyPath("5000")]: [{ status: 404, body: { error: { errors: [{ reason: "notFound" }] } } }],
    "/profile": [{ status: 200, body: { emailAddress: SELF, historyId: "7000" } }],
    [listPath()]: [{ status: 200, body: { messages: [{ id: "m1" }, { id: "m2" }] } }],
    ...metadataScript(MAILBOX),
  });
  const r = await adapter.pull(ANCHORED);
  assert.equal(r.outcome, "history_expired_relisted");
  assert.deepEqual(r.cursor, { historyId: "7000", backfillPageToken: null, backfillComplete: true });
  assert.equal(r.events.length, 2);
});

test("3A-0 transient failure: 5xx is retried a bounded number of times, then the pull reports failure and advances nothing", async () => {
  const { adapter, log } = harness({ [historyPath("5000")]: [{ status: 503, body: {} }] });
  const r = await adapter.pull(ANCHORED);
  assert.equal(r.outcome, "transient_failure");
  assert.deepEqual(r.cursor, ANCHORED, "the cursor did not move");
  assert.equal(r.events.length, 0);
  assert.equal(log.length, 3, "one call plus two retries");
  assert.deepEqual(log.map((l) => l.attempt), [1, 2, 3]);
});

test("3A-0 rate limiting: 429 honours Retry-After and succeeds afterwards; a limit that outlasts every retry is a transient failure, never a reconnect", async () => {
  const limited = { status: 429, body: { error: { errors: [{ reason: "rateLimitExceeded" }] } }, headers: { "Retry-After": "2" } };
  const { adapter, sleeps, log } = harness({ [historyPath("5000")]: [limited, limited, { status: 200, body: historyPage(["m1"], "5001") }], ...metadataScript(MAILBOX) });
  const r = await adapter.pull(ANCHORED);
  assert.equal(r.outcome, "ok");
  assert.deepEqual(sleeps, [2000, 2000], "Retry-After in seconds, honoured");
  assert.deepEqual(log.filter((l) => l.path === "/history").map((l) => [l.status, l.attempt]), [[429, 1], [429, 2], [200, 3]]);

  const forbidden = { status: 403, body: { error: { errors: [{ reason: "userRateLimitExceeded" }] } } };
  const b = harness({ [historyPath("5000")]: [forbidden] });
  const rb = await b.adapter.pull(ANCHORED);
  assert.equal(rb.outcome, "transient_failure");
  assert.equal(b.log.length, 6, "six attempts, as in the production client");
  assert.ok(b.sleeps.every((ms) => ms >= 750 && ms <= 30_000), "exponential backoff with jitter, capped");
  // Without Retry-After the delays grow: 1.5 s ceiling, 3 s, 6 s, 12 s, 24 s (random fixed at 0.5 → three quarters of each).
  assert.deepEqual(b.sleeps, [1125, 2250, 4500, 9000, 18000]);

  const c = harness({ [historyPath("5000")]: [{ status: 401, body: { error: { errors: [{ reason: "authError" }] } } }] });
  assert.equal((await c.adapter.pull(ANCHORED)).outcome, "reauth_required");
  assert.equal(c.log.length, 1, "an auth failure is not retried");
});

test("3A-0 one thousand history changes: paged to completion, every id described once; beyond the page cap the pull re-lists instead of skipping silently", async () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `x${i}`);
  const pages = Array.from({ length: 10 }, (_, p) => ids.slice(p * 100, p * 100 + 100));
  const script: Script = {};
  pages.forEach((page, p) => { script[historyPath("5000", p ? `hp${p}` : undefined)] = [{ status: 200, body: historyPage(page, String(5000 + p + 1), p < 9 ? `hp${p + 1}` : undefined) }]; });
  for (const id of ids) script[metaPath(id)] = [{ status: 200, body: gmailMessage({ id, threadId: `t${id}`, from: `P <p${id}@ext.example>`, to: [SELF], subject: `Note ${id}`, at: "2026-10-01T08:00:00.000Z" }, "metadata") }];
  const { adapter, log } = harness(script, { maxHistoryPages: 20 });
  const r = await adapter.pull(ANCHORED);
  assert.equal(r.outcome, "ok");
  assert.equal(r.stats.historyPages, 10);
  assert.equal(r.events.length, 1000);
  assert.equal(r.cursor.historyId, "5010");
  assert.equal(log.filter((l) => l.path === "/messages/{id}").length, 1000);

  // The same feed with a cap of 5 pages: not advanced to a mid-feed historyId, not silently truncated.
  const script2: Script = {};
  pages.forEach((page, p) => { script2[historyPath("5000", p ? `hp${p}` : undefined)] = [{ status: 200, body: historyPage(page, String(5000 + p + 1), p < 9 ? `hp${p + 1}` : undefined) }]; });
  script2["/profile"] = [{ status: 200, body: { emailAddress: SELF, historyId: "5010" } }];
  script2[listPath()] = [{ status: 200, body: { messages: [{ id: "x999" }] } }];
  script2[metaPath("x999")] = script[metaPath("x999")]!;
  const b = harness(script2, { maxHistoryPages: 5 });
  const rb = await b.adapter.pull(ANCHORED);
  assert.equal(rb.outcome, "history_overflow_relisted");
  assert.equal(rb.cursor.historyId, "5010", "re-anchored at the profile's current historyId");
  assert.equal(rb.stats.historyPages, 5);
});

test("3A-0 duplicate deliveries: the same id in several history records is described once, and a re-delivered event is dropped by the event log", async () => {
  const { adapter } = harness({
    [historyPath("5000")]: [{ status: 200, body: { history: [
      { id: "h1", messagesAdded: [{ message: { id: "m1" } }] }, { id: "h2", labelsAdded: [{ message: { id: "m1" } }] }, { id: "h3", labelsRemoved: [{ message: { id: "m1" } }] }, { id: "h4", messagesAdded: [{ message: { id: "m2" } }] },
    ], historyId: "5004" } }],
    ...metadataScript(MAILBOX),
  });
  const r = await adapter.pull(ANCHORED);
  assert.equal(r.events.length, 2);
  assert.equal(r.stats.metadataReads, 2, "one read per distinct message, whatever the number of history records");
  const log = new EventLog(new Ids(), new Clock("2026-10-02T10:00:00.000Z"));
  const statuses = [...r.events, ...r.events].map((e) => log.ingest(e.event).status);
  assert.deepEqual(statuses, ["accepted", "accepted", "duplicate", "duplicate"]);
});

test("3A-0 deletion: messagesDeleted and a 404 on fetch both report the message as gone, and a deleted id is never also described", async () => {
  const { adapter, log } = harness({
    [historyPath("5000")]: [{ status: 200, body: historyPage(["m1", "m2"], "5003", undefined, ["m2", "zz"]) }],
    ...metadataScript([MAILBOX[0]!]),
  });
  const r = await adapter.pull(ANCHORED);
  assert.deepEqual(r.events.map((e) => e.event.providerRef.objectId), ["m1"]);
  assert.deepEqual(r.deletedObjectIds.sort(), ["m2", "zz"]);
  assert.equal(log.filter((l) => l.path === "/messages/{id}").length, 1, "a deleted message is not fetched");

  const b = harness({ [historyPath("5000")]: [{ status: 200, body: historyPage(["gone"], "5001") }] });
  const rb = await b.adapter.pull(ANCHORED);
  assert.deepEqual([rb.outcome, rb.events.length, rb.deletedObjectIds], ["ok", 0, ["gone"]]);
});

test("3A-0 body just in time: fetchBody returns text and attachment names and nothing of it appears in any event or log", async () => {
  const { adapter, log } = harness({ [fullPath("s1")]: [{ status: 200, body: gmailMessage(MAILBOX[3]!, "full") }] });
  const b = await adapter.fetchBody("s1");
  assert.match(b.body, /Frankfurt/);
  assert.deepEqual(b.attachmentNames, ["residency-note.pdf"]);
  assert.doesNotMatch(JSON.stringify(log), /Frankfurt|s1|residency/);
});

test("3A-0 no provider writes: every call the transport ever makes is a GET, the transport exposes no other verb, and the connector imports no write helper", async () => {
  const { adapter, fetch } = harness({
    "/profile": [PROFILE], [listPath()]: [{ status: 200, body: { messages: MAILBOX.map((m) => ({ id: m.id })) } }], ...metadataScript(MAILBOX),
    [historyPath("5000")]: [{ status: 200, body: historyPage(["m1"], "5001") }], [fullPath("m1")]: [{ status: 200, body: gmailMessage(MAILBOX[0]!, "full") }],
    "/threads/th1?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc": [{ status: 200, body: { messages: MAILBOX.filter((m) => m.threadId === "th1").map((m) => gmailMessage(m, "metadata")) } }],
  });
  await adapter.pull(EMPTY_CURSOR); await adapter.pull(ANCHORED); await adapter.fetchBody("m1");
  assert.deepEqual((await adapter.threadParticipants("th1")).sort(), [IKER, MARTA, SELF].sort());
  assert.ok(fetch.calls.length >= 9);
  for (const c of fetch.calls) {
    assert.equal(c.init.method, undefined, "no method is ever set: fetch's default GET is the only verb");
    assert.deepEqual(Object.keys(c.init).sort(), ["headers", "signal"], "headers and the timeout signal only: no body, no method");
    assert.deepEqual(Object.keys(c.init.headers), ["Authorization"], "no content-type, no body");
  }
  // Type-level: the transport interface has exactly one member.
  const proto = Object.getOwnPropertyNames(HttpGmailReadTransport.prototype).filter((n) => n !== "constructor");
  assert.deepEqual(proto, ["get"]);
  // Static: the connector sources name no write helper of the application and set no HTTP method.
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "connectors");
  const forbidden = /\b(batchModifyLabels|ensureLabel|createDraft|sendDraft|gmailPost|modify|trash|untrash|batchDelete|insert|import|send)\b\s*\(|method\s*:(?!\s*"GET")|["'](POST|PUT|PATCH|DELETE)["']|from\s+["'][^"']*apps\/web/;
  for (const f of readdirSync(dir)) {
    const src = readFileSync(path.join(dir, f), "utf8").split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*")).join("\n");
    assert.doesNotMatch(src, forbidden, `${f} must not be able to write or import the application`);
  }
  assert.equal(endpointShape("/messages/18c4abc?format=full"), "/messages/{id}");
  assert.ok(new GmailReadError("other", "/x", 400, "r") instanceof Error);
});

test("3A-0 sent-by-me is the mailbox's own SENT label, never the From header", () => {
  const { adapter } = harness({});
  const forged = adapter.headersOf(gmailMessage({ id: "z1", threadId: "tz", from: `Sam Rivera <${SELF}>`, to: [SELF], subject: "Contact form", at: "2026-10-01T08:00:00.000Z", labels: ["INBOX", "UNREAD"] }, "metadata") as never);
  assert.equal(forged.sentByMe, false, "From equals the user's address, but it is not in Sent");
  assert.equal(adapter.toEvent(forged).type, "message.received");
  const sent = adapter.headersOf(gmailMessage(MAILBOX[3]!, "metadata") as never);
  assert.deepEqual([sent.sentByMe, adapter.toEvent(sent).type], [true, "message.sent"]);
  assert.equal(adapter.toEvent(sent).meta.descriptor, undefined, "no authentication claim is derived from message headers");
});


test("3A-timeout a Gmail request that never answers is aborted by the transport's ceiling and retried as a transient failure, never a hang", async () => {
  const log: RequestLogEntry[] = [];
  const sleeps: number[] = [];
  let calls = 0;
  const neverAnswers = (_url: string, init: { signal?: AbortSignal }) => new Promise<never>((_resolve, reject) => { calls++; init.signal?.addEventListener("abort", () => reject(init.signal!.reason)); });
  const transport = new HttpGmailReadTransport({ token: async () => "tok-synthetic", fetchImpl: neverAnswers as never, log, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5, requestTimeoutMs: 20 });
  const started = Date.now();
  // The transport's timeout timer does not keep the process alive by itself, and this fake request opens no socket.
  // On Node 22 the test process would therefore end before the timeout fires; a real server always has work pending.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await assert.rejects(transport.get("/profile"), (e: unknown) => e instanceof GmailReadError && e.kind === "transient" && e.status === 0 && e.reason === "timeout");
  } finally { clearInterval(keepAlive); }
  assert.ok(Date.now() - started < 2000, "bounded by the ceiling, not by the socket");
  assert.equal(calls, 3, "the first attempt plus the two transient retries");
  assert.deepEqual(log.map((l) => l.status), [0, 0, 0], "each attempt is logged with status 0");
});
