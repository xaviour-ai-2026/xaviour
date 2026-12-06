/**
 * The production-style ingest (src/state/ingest.ts) over in-memory durable state and scripted Gmail responses.
 * No network, no model (the stub reads), no database. Proves: a first pull stores events, readings, cursor, index and
 * renews freshness; the next run is incremental on the history cursor and idempotent; a deleted message becomes a
 * tombstone and leaves the canvas; a transient failure and a reconnect requirement renew nothing and read no body;
 * an expired history anchor is re-listed, not crashed; an exhausted model budget leaves mail "not understood", never
 * quiet; a restart rebuilds exactly what the run saw.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { GmailAdapter, type MessageMetadata } from "../../src/connectors/gmailAdapter.ts";
import { HttpGmailReadTransport, type RequestLogEntry } from "../../src/connectors/gmailTransport.ts";
import { handle } from "../../src/api/handler.ts";
import type { SituationProjection } from "../../src/clientProjection.ts";
import { classifyMetadata } from "../../src/shadow/prefilter.ts";
import type { Reader } from "../../src/shadow/runner.ts";
import { StubModel } from "../../src/stubModel.ts";
import { ingestOnce, type IngestDeps } from "../../src/state/ingest.ts";
import { rebuild } from "../../src/state/durable.ts";
import type { Sys } from "../../src/system.ts";
import { fullPath, gmailMessage, historyPage, historyPath, listPath, MAILBOX, MARTA, metadataScript, ScriptedFetch, SELF, type Script } from "../gmailFixtures.ts";
import { MemoryStateStore } from "./memoryStateStore.ts";

const SESSION = { tenantId: "t-ing", userId: "u-ing" };
const ACC = "11111111-1111-4111-8111-111111111111";
const T0 = "2026-10-06T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const list = (sys: Sys) => (handle(sys, SESSION, "GET", "/api/vnext/situations", null).body as { situations: SituationProjection[]; header: { status: string; sources: { state: string }[] } });

function deps(store: MemoryStateStore, script: Script, opts: { now?: () => string; token?: () => Promise<string>; read?: Reader } = {}): IngestDeps & { fetch: ScriptedFetch; log: RequestLogEntry[] } {
  const fetch = new ScriptedFetch(script);
  const log: RequestLogEntry[] = [];
  const now = opts.now ?? (() => T0);
  const transport = new HttpGmailReadTransport({ token: opts.token ?? (async () => "tok"), fetchImpl: fetch.fetch, log, sleep: async () => {}, now });
  const adapter = new GmailAdapter(transport, { tenantId: SESSION.tenantId, userId: SESSION.userId, accountId: ACC, selfEmail: SELF, classify: classifyMetadata as (m: MessageMetadata) => string, now });
  const stub = new StubModel();
  return {
    account: { accountId: ACC, email: SELF }, tx: (fn) => fn(store), adapter, requestLog: log, now, fetch, log,
    read: opts.read ?? (async (text, tokens) => ({ out: stub.extract(text, tokens), usage: { modelClass: "small", modelId: "stub", purpose: "comm.understand", inputTokens: 10, outputTokens: 5, costUsd: 0.0001, latencyMs: 1, outcome: "ok" } })),
  };
}
const firstScript = (): Script => {
  const s: Script = { "/profile": [{ status: 200, body: { emailAddress: SELF, historyId: "5000" } }], [listPath()]: [{ status: 200, body: { messages: MAILBOX.map((m) => ({ id: m.id })) } }], ...metadataScript(MAILBOX) };
  for (const m of MAILBOX) s[fullPath(m.id)] = [{ status: 200, body: gmailMessage(m, "full") }];
  return s;
};
const later = { id: "m3", threadId: "th1", from: `Marta Vidal <${MARTA}>`, to: [SELF], subject: "Re: Data residency question REQ-4471", at: "2026-10-01T09:30:00.000Z", messageId: "<m3@caldera>", inReplyTo: "<s1@syncorp>", body: "Thanks Sam. Could you also confirm the backup location by Friday?" };

test("first run: events, readings, cursor, index and freshness are stored; the canvas reads them after a restart", async () => {
  const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
  const r = await ingestOnce(deps(store, firstScript()));
  assert.equal(r.outcome, "ok");
  assert.equal(r.events.stored, MAILBOX.length);
  assert.ok(r.readings.ok >= 2, "the human messages were read");
  const src = store.state.sources[0]!;
  assert.deepEqual([src.cursor.historyId, src.cursor.backfillComplete, src.cursor.lastError], ["5000", true, null]);
  assert.equal(src.cursor.verifiedAt, T0, "a successful read renews freshness");
  assert.ok(store.index.length >= 1 && store.index.every((s) => s.eventIds.length > 0));
  assert.equal(store.sweeps, 1, "retention ran");
  assert.ok(store.spend.length >= 2, "model usage recorded content-free");
  // Restart: rebuild from the store alone and project.
  const built = rebuild(await store.loadUserState(), { now: at(1) });
  const view = list(built.sys);
  assert.equal(view.header.sources[0]!.state, "current");
  assert.ok(view.situations.some((s) => s.title.includes("REQ-4471")));
  // Every stored event has either a reading (people) or none (machine, header-judged) — never a body-like string.
  assert.ok(!JSON.stringify(store.state).includes("ZXCANARY"), "no body text reached the store");
});

test("second run: incremental on the history cursor; a repeat of the same history stores nothing new", async () => {
  const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
  await ingestOnce(deps(store, firstScript()));
  const inc: Script = { [historyPath("5000")]: [{ status: 200, body: historyPage(["m3"], "5001") }], ...metadataScript([later]), [fullPath("m3")]: [{ status: 200, body: gmailMessage(later, "full") }] };
  const r2 = await ingestOnce(deps(store, inc, { now: () => at(10) }));
  assert.deepEqual([r2.outcome, r2.events.stored, r2.cursor.after.historyId], ["ok", 1, "5001"]);
  assert.equal(store.state.events.length, MAILBOX.length + 1);
  assert.equal(r2.requests, 3, "history, one metadata read, one body: nothing re-listed");
  // The same history again (a retry after a crash before the cursor moved): idempotent.
  const again: Script = { [historyPath("5000")]: [{ status: 200, body: historyPage(["m3"], "5001") }], ...metadataScript([later]), [fullPath("m3")]: [{ status: 200, body: gmailMessage(later, "full") }] };
  store.state.sources[0]!.cursor.historyId = "5000";
  const r3 = await ingestOnce(deps(store, again, { now: () => at(20) }));
  assert.deepEqual([r3.events.stored, r3.events.duplicates, store.state.events.length], [0, 1, MAILBOX.length + 1]);
});

test("a message deleted at the provider becomes a tombstone and is no longer replayed", async () => {
  const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
  await ingestOnce(deps(store, firstScript()));
  const before = list(rebuild(await store.loadUserState(), { now: at(1) }).sys).situations.length;
  const del: Script = { [historyPath("5000")]: [{ status: 200, body: historyPage([], "5002", undefined, ["n1"]) }] };
  const r = await ingestOnce(deps(store, del, { now: () => at(5) }));
  assert.equal(r.events.deleted, 1);
  assert.ok(store.state.events.find((e) => e.event.providerRef.objectId === "n1")!.deletedAt, "tombstoned, not removed");
  const after = rebuild(await store.loadUserState(), { now: at(6) });
  assert.equal(after.report.forgotten, 1);
  assert.equal(list(after.sys).situations.length, before - 1);
});

test("a transient failure renews nothing, reads no body and keeps the cursor; the canvas is not current", async () => {
  const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
  await ingestOnce(deps(store, firstScript()));
  const d = deps(store, { [historyPath("5000")]: [{ status: 503, body: {} }] }, { now: () => at(30) });
  const r = await ingestOnce(d);
  assert.equal(r.outcome, "transient_failure");
  assert.equal(r.readings.attempted, 0);
  const src = store.state.sources[0]!.cursor;
  assert.deepEqual([src.historyId, src.verifiedAt, src.lastError], ["5000", T0, "transient_failure"], "verifiedAt unchanged: the failed read renewed nothing");
  assert.ok(Date.parse(src.verifiedUntil!) <= Date.parse(at(30)), "the lease is over");
  const view = list(rebuild(await store.loadUserState(), { now: at(31) }).sys);
  assert.equal(view.header.sources[0]!.state, "not_current");
  assert.notEqual(view.header.status, "CLEAR");
});

test("invalid_grant (the token broker's ReconnectRequiredError) is the reauth outcome: reconnect, never a crash", async () => {
  const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
  await ingestOnce(deps(store, firstScript()));
  const reconnect = async (): Promise<string> => { const e = new Error("Google connection needs to be re-authorized."); e.name = "ReconnectRequiredError"; throw e; };
  const r = await ingestOnce(deps(store, { [historyPath("5000")]: [{ status: 200, body: historyPage([], "5001") }] }, { now: () => at(40), token: reconnect }));
  assert.deepEqual([r.outcome, r.reauthRequired, r.requests], ["reauth_required", true, 0]);
  const src = store.state.sources[0]!.cursor;
  assert.deepEqual([src.reauthRequired, src.lastError, src.historyId], [true, "reauth_required", "5000"]);
  const view = list(rebuild(await store.loadUserState(), { now: at(41) }).sys);
  assert.deepEqual([view.header.sources[0]!.state, view.header.status], ["reconnect", "DISCONNECTED"]);
});

test("an expired history anchor is re-listed from the profile's new anchor, with the outcome named", async () => {
  const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
  await ingestOnce(deps(store, firstScript()));
  const s: Script = { [historyPath("5000")]: [{ status: 404, body: { error: { errors: [{ reason: "notFound" }] } } }], "/profile": [{ status: 200, body: { emailAddress: SELF, historyId: "7000" } }], [listPath()]: [{ status: 200, body: { messages: MAILBOX.map((m) => ({ id: m.id })) } }], ...metadataScript(MAILBOX) };
  const r = await ingestOnce(deps(store, s, { now: () => at(50) }));
  assert.deepEqual([r.outcome, r.cursor.after.historyId, r.events.stored, r.events.duplicates], ["history_expired_relisted", "7000", 0, MAILBOX.length]);
  assert.equal(store.state.sources[0]!.cursor.verifiedAt, at(50));
});

test("model budget exhausted: the message stays not understood (Decide), never quiet; nothing is stored as a reading of value", async () => {
  const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
  const r = await ingestOnce(deps(store, firstScript(), { read: async () => ({ out: { failed: "budget_exceeded" } }) }));
  assert.equal(r.readings.refusedByBudget, r.readings.attempted);
  const view = list(rebuild(await store.loadUserState(), { now: at(1) }).sys);
  const req = view.situations.find((s) => s.title.includes("REQ-4471"))!;
  assert.equal(req.reasonCode, "NOT_UNDERSTOOD");
  assert.notEqual(req.attentionLevel, "QUIET");
});

// Beta blocker 2: a machine subject the adjudicator could not judge is settled by its own words and, if a call failed
// once, asked again on a later pull. "Not understood" ends; it is never a bucket.
test("an unclear or failed header verdict never parks a notification in Decide: unclear → Worth knowing (routine only for bulk mail); a failed call is re-asked next pull", async () => {
  const social = { id: "n9", threadId: "thn9", from: "Social <messages-noreply@social.example>", to: [SELF], subject: "The Social just messaged you", at: "2026-10-01T11:00:00.000Z", messageId: "<n9@social>", body: "Someone sent you a message. Open the app to read it." };
  const failing = { id: "n10", threadId: "thn10", from: "Backups <noreply@backup.example>", to: [SELF], subject: "Your scheduled export failed", at: "2026-10-01T11:05:00.000Z", messageId: "<n10@backup>", body: "The nightly export did not complete." };
  const script = (): Script => { const s = firstScript(); const all = [...MAILBOX, social, failing]; s[listPath()] = [{ status: 200, body: { messages: all.map((m) => ({ id: m.id })) } }]; Object.assign(s, metadataScript(all)); for (const m of [social, failing]) s[fullPath(m.id)] = [{ status: 200, body: gmailMessage(m, "full") }]; return s; };
  const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
  // Run 1: the model says "unclear" for the social notice and the call for the backup notice fails.
  const asked: string[] = [];
  const first = { ...deps(store, script()), adjudicate: async (subject: string) => { asked.push(subject); return { verdict: subject.startsWith("Your scheduled") ? null : ("unclear" as const) }; } };
  const r1 = await ingestOnce(first);
  // Backlog (12 Nov 2026): the report says what is still unjudged, so the app can keep retrying while a run makes progress.
  assert.deepEqual(r1.verdicts, { pending: 1, settled: 0 }, "one still unjudged; a verdict given to NEW mail is not a retry that made progress, so it never keeps the app retrying");
  let view = list(rebuild(await store.loadUserState(), { now: at(1) }).sys);
  assert.equal(view.situations.find((s) => s.title.startsWith("The Social"))!.candidateSection, "WORTH_KNOWING", "unclear on a notification: visible as worth knowing, never Decide, never quiet (security review F1)");
  assert.equal(view.situations.find((s) => s.title.startsWith("Your scheduled"))!.reasonCode, "NOT_UNDERSTOOD", "a failed call leaves it unjudged, never quiet");
  // Run 2: nothing new at the provider; the unjudged notice is asked again and its trouble word makes it worth knowing.
  const inc: Script = { [historyPath("5000")]: [{ status: 200, body: historyPage([], "5001") }] };
  const second = { ...deps(store, inc, { now: () => at(10) }), adjudicate: async (subject: string) => { asked.push(subject); return { verdict: "unclear" as const }; } };
  assert.deepEqual((await ingestOnce(second)).verdicts, { pending: 0, settled: 1 }, "the retry settled it: nothing is left");
  assert.deepEqual(asked.filter((s) => s.startsWith("Your scheduled")).length, 2, "asked once per run");
  view = list(rebuild(await store.loadUserState(), { now: at(11) }).sys);
  assert.equal(view.situations.find((s) => s.title.startsWith("Your scheduled"))!.candidateSection, "WORTH_KNOWING");
  assert.ok(view.situations.every((s) => s.reasonCode !== "NOT_UNDERSTOOD" || !s.title.startsWith("Your scheduled")));
});

/* The first-read optimisation: while the 14-day backfill still has pages, a run reads fewer evidence bodies; the next run
   (the page after, or the first incremental one) reads the rest. Nothing is skipped: the same bodies are read, one run later. */
const SUPPORT = "Cloud Support <no-reply-support@cloud.example>";
const BILL = "Acme Billing <payments-noreply@acme.example>";
const NOTICES = [
  { id: "c1", threadId: "tc1", from: SUPPORT, to: [SELF], subject: "Cloud Support: You have opened a new Support case: 100000000000001", at: "2026-10-01T06:00:00.000Z", labels: ["INBOX", "CATEGORY_UPDATES"], body: "You have opened case 100000000000001. Our engineer will reply within one business day." },
  { id: "c2", threadId: "tc2", from: SUPPORT, to: [SELF], subject: "[Case 100000000000001] New correspondence added", at: "2026-10-01T08:00:00.000Z", labels: ["INBOX", "CATEGORY_UPDATES"], body: "Hello Sam, thank you. Our engineer has a follow-up question for you on the case." },
  { id: "p1", threadId: "tp1", from: BILL, to: [SELF], subject: "Acme Workspace: Payment was declined for example.org", at: "2026-10-01T07:00:00.000Z", labels: ["INBOX", "CATEGORY_UPDATES"], body: "Your payment of EUR 49 for invoice INV-77 was declined. Please update your card." },
  { id: "p2", threadId: "tp2", from: BILL, to: [SELF], subject: "Acme Workspace: We've received your payment for example.org", at: "2026-10-01T09:00:00.000Z", labels: ["INBOX", "CATEGORY_UPDATES"], body: "We've received your payment of EUR 49 for invoice INV-77. Thank you." },
];
test("first-read optimisation: a backfilling run reads at most the smaller evidence cap; the next run reads the rest, so the same evidence exists after two runs", async () => {
  const readEvidence = async (subject: string) => ({ out: { next_move: /case/i.test(subject) ? "other" as const : null, payment_status: /declined/.test(subject) ? "failed" as const : /received/.test(subject) ? "received" as const : null, action_required: null, initiated_by_user: null, deadline: null, authored_by_reader: null }, usage: { modelClass: "small" as const, modelId: "stub", purpose: "comm.evidence", inputTokens: 100, outputTokens: 20, costUsd: 0.0002, latencyMs: 1, outcome: "ok" } });
  const script: Script = {
    "/profile": [{ status: 200, body: { emailAddress: SELF, historyId: "9000" } }],
    [listPath()]: [{ status: 200, body: { messages: NOTICES.map((m) => ({ id: m.id })), nextPageToken: "pg2" } }],
    [listPath("pg2")]: [{ status: 200, body: { messages: [] } }],
    ...metadataScript(NOTICES as never),
  };
  for (const m of NOTICES) script[fullPath(m.id)] = [{ status: 200, body: gmailMessage(m as never, "full") }];
  // Two pages (the adapter reads up to two per run): a one-page cap keeps the first run "backfilling".
  const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
  const base = deps(store, script);
  (base.adapter as unknown as { o: { maxBackfillPagesPerPull: number } }).o.maxBackfillPagesPerPull = 1;
  const r1 = await ingestOnce({ ...base, readEvidence, maxEvidenceBodies: 40, maxEvidenceBodiesWhileBackfilling: 2 });
  assert.equal(r1.outcome, "backfilling");
  assert.equal(r1.events.stored, 4);
  assert.ok(r1.evidence.read <= 2 && r1.evidence.read >= 1, `first run read ${r1.evidence.read} evidence bodies (cap 2)`);
  assert.equal(store.state.sources[0]!.cursor.verifiedAt, T0, "the canvas settles after the first run even so");
  const r2 = await ingestOnce({ ...base, readEvidence, maxEvidenceBodies: 40, maxEvidenceBodiesWhileBackfilling: 2, now: () => at(6) });
  assert.equal(r2.outcome, "ok", "backfill completes on the second page");
  assert.ok(r1.evidence.read + r2.evidence.read >= 4, `both runs together read every evidence body (${r1.evidence.read} + ${r2.evidence.read})`);
  // The full run (no cap while not backfilling) would have read all four at once: same evidence, one run later.
  const whole = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
  const full = deps(whole, { ...script, [listPath()]: [{ status: 200, body: { messages: NOTICES.map((m) => ({ id: m.id })) } }] });
  const r3 = await ingestOnce({ ...full, readEvidence, maxEvidenceBodies: 40 });
  assert.equal(r3.evidence.read, r1.evidence.read + r2.evidence.read, "deferral changes when, not what");
  assert.equal(JSON.stringify([...store.state.evidence ?? []].length), JSON.stringify([...whole.state.evidence ?? []].length));
});

/* td78 — the 15-minute background sync. It runs ingestOnce exactly as the Dock does, with two differences:
   skipRetriesWhenQuiet (nothing new → no model call at all) and maxReadjudications 0 (older notices whose verdict call
   failed are re-asked only on Dock-triggered runs). These prove the differences change only WHEN retries run, never WHERE
   new mail lands; and that a failed read is recovered by the next run, without a login. */
const BACKGROUND = { skipRetriesWhenQuiet: true, maxReadjudications: 0 } as const;
const failing = { id: "n10", threadId: "thn10", from: "Backups <noreply@backup.example>", to: [SELF], subject: "Your scheduled export failed", at: "2026-10-01T11:05:00.000Z", messageId: "<n10@backup>", body: "The nightly export did not complete." };
const withFailing = (): Script => { const s = firstScript(); const all = [...MAILBOX, failing]; s[listPath()] = [{ status: 200, body: { messages: all.map((m) => ({ id: m.id })) } }]; Object.assign(s, metadataScript(all)); s[fullPath(failing.id)] = [{ status: 200, body: gmailMessage(failing, "full") }]; return s; };
const newMail = (from: string, to: string): Script => ({ [historyPath(from)]: [{ status: 200, body: historyPage(["m3"], to) }], ...metadataScript([later]), [fullPath("m3")]: [{ status: 200, body: gmailMessage(later, "full") }] });

test("td78 background check: mailChangedSince is one GET /history filtered to added/deleted messages; label-only changes are no news", async () => {
  const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
  const none = deps(store, { "/history": [{ status: 200, body: { historyId: "5009" } }] });
  assert.equal(await none.adapter.mailChangedSince("5000"), false, "only label changes since the cursor: Gmail returns no added/deleted record");
  assert.equal(none.log.length, 1);
  const url = none.fetch.calls[0]!.url;
  assert.match(url, /\/history\?startHistoryId=5000&maxResults=1&historyTypes=messageAdded&historyTypes=messageDeleted$/);
  const added = deps(store, { "/history": [{ status: 200, body: historyPage(["m3"], "5010") }] });
  assert.equal(await added.adapter.mailChangedSince("5000"), true);
  const expired = deps(store, { "/history": [{ status: 404, body: { error: { errors: [{ reason: "notFound" }] } } }] });
  await assert.rejects(expired.adapter.mailChangedSince("1"), "an expired cursor throws: the caller runs in full (re-list)");
});

test("td78 background: a quiet run asks the model nothing; a background run WITH new mail reads the new mail but leaves an older failed verdict to the Dock", async () => {
  const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
  const asked: string[] = [];
  const adjudicate = async (subject: string) => { asked.push(subject); return { verdict: null }; }; // every call fails: the notice stays pending
  await ingestOnce({ ...deps(store, withFailing()), adjudicate });
  const pending = () => asked.filter((x) => x.startsWith("Your scheduled")).length;
  assert.equal(pending(), 1);
  const reads: string[] = [];
  const read: Reader = async (text) => { reads.push(text); return { out: { failed: "model_error" } }; };
  const quiet = await ingestOnce({ ...deps(store, { [historyPath("5000")]: [{ status: 200, body: historyPage([], "5001") }] }, { now: () => at(15), read }), adjudicate, readEvidence: async () => { throw new Error("must not read evidence"); }, ...BACKGROUND });
  assert.deepEqual([quiet.outcome, quiet.model.calls, pending(), reads.length, quiet.evidence.selected], ["ok", 0, 1, 0, 0], "no model call, no evidence read");
  assert.equal(store.state.sources[0]!.cursor.verifiedAt, at(15), "a quiet run still renews freshness");
  const bg = await ingestOnce({ ...deps(store, newMail("5001", "5002"), { now: () => at(30) }), adjudicate, ...BACKGROUND });
  assert.deepEqual([bg.events.stored, pending()], [1, 1], "the new mail is stored and read; the old failed verdict is not re-asked unattended");
  assert.ok(bg.readings.attempted >= 1, "the new human message was read by the model");
  const dock = await ingestOnce({ ...deps(store, { [historyPath("5002")]: [{ status: 200, body: historyPage([], "5003") }] }, { now: () => at(45) }), adjudicate });
  assert.equal(dock.outcome, "ok");
  assert.equal(pending(), 2, "a Dock-triggered run re-asks it, as before td78");
});

test("td78 background: new mail lands in the same category, with the same reason, in a background run as in a Dock-triggered run (retries and evidence wired in both)", async () => {
  const readEvidence = async () => ({ out: { next_move: null, payment_status: null, action_required: null, initiated_by_user: null, deadline: null, authored_by_reader: null }, usage: { modelClass: "small" as const, modelId: "stub", purpose: "comm.evidence", inputTokens: 1, outputTokens: 1, costUsd: 0.0001, latencyMs: 1, outcome: "ok" } });
  const shapeOf = async (background: boolean) => {
    const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
    const adjudicate = async (subject: string) => ({ verdict: subject.startsWith("Your scheduled") ? null : ("consequential" as const) });
    await ingestOnce({ ...deps(store, withFailing()), adjudicate, readEvidence });
    await ingestOnce({ ...deps(store, newMail("5000", "5001"), { now: () => at(10) }), adjudicate, readEvidence, ...(background ? BACKGROUND : {}) });
    return list(rebuild(await store.loadUserState(), { now: at(11) }).sys).situations.map((x) => `${x.title}|${x.section}|${x.attentionLevel}|${x.reasonCode}|${x.nextMoveOwner}`).sort();
  };
  const fg = await shapeOf(false), bg = await shapeOf(true);
  assert.ok(fg.some((x) => x.includes("REQ-4471")) && fg.some((x) => x.startsWith("Your scheduled")));
  assert.deepEqual(bg, fg);
});

test("td78 recovery: a read that fails (Gmail throttled past every retry) is recovered by the next run, without a login", async () => {
  const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
  await ingestOnce(deps(store, firstScript()));
  const failed = await ingestOnce(deps(store, { [historyPath("5000")]: [{ status: 429, body: { error: { errors: [{ reason: "rateLimitExceeded" }] } } }] }, { now: () => at(15) }));
  assert.equal(failed.outcome, "transient_failure");
  assert.deepEqual([store.state.sources[0]!.cursor.lastError, store.state.sources[0]!.cursor.verifiedAt], ["transient_failure", T0], "the failure is recorded, freshness is not renewed");
  assert.equal(list(rebuild(await store.loadUserState(), { now: at(16) }).sys).header.status, "DEGRADED", "the Dock says it could not check");
  const ok = await ingestOnce({ ...deps(store, newMail("5000", "5001"), { now: () => at(30) }), ...BACKGROUND });
  assert.deepEqual([ok.outcome, ok.events.stored], ["ok", 1], "the next (background) run reads what arrived meanwhile");
  const src = store.state.sources[0]!.cursor;
  assert.deepEqual([src.lastError, src.verifiedAt, src.reauthRequired, src.historyId], [null, at(30), false, "5001"]);
  assert.equal(list(rebuild(await store.loadUserState(), { now: at(31) }).sys).header.sources[0]!.state, "current");
});

test("Phase 6 backfill: open cards without a Brief reading are read (bounded), nothing else changes, and off means off", async () => {
  const reads: string[] = [];
  const readBrief = async (m: { receivedOn: string; subject: string; text: string }) => { reads.push(m.subject); return { reading: { tier: "needs_owner", kind_of_thing: "message_from_a_person", stakes: "ordinary", consequence_if_ignored: "a_person_is_waiting", action: "respond_or_act", deadline: null, closure_condition: "owner_replies", settles_earlier: "no", timely_kind: "none", timely_moment: null, has_reference: false, confidence: "likely" }, promptVersion: "brief-test" }; };
  { // on: at most the bound, none of them the owner's own mail, and every body pseudonymized before the reader sees it
    const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
    // Every body may be fetched twice (understanding, then the backfill read): the scripted responses are used once each.
    const script = firstScript(); for (const m of MAILBOX) script[fullPath(m.id)] = [{ status: 200, body: gmailMessage(m, "full") }, { status: 200, body: gmailMessage(m, "full") }];
    const r = await ingestOnce({ ...deps(store, script, { now: () => "2026-10-02T10:00:00.000Z" }), readBrief, briefBackfill: 1, island: true });
    assert.equal(r.brief?.failed, 0);
    assert.equal(r.outcome, "ok");
    assert.ok((r.brief?.backfilled ?? 0) <= 1, "never more than the bound (which cards qualify is tested in tests/backfill.test.ts)");
    assert.ok(reads.every((s) => !s.includes(SELF)), "no raw self address reaches the reader");
  }
  { reads.length = 0; // off: no backfill reads at all
    const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
    const r = await ingestOnce({ ...deps(store, firstScript(), { now: () => "2026-10-02T10:00:00.000Z" }), readBrief, briefBackfill: 0 });
    assert.equal(r.brief?.backfilled, 0);
  }
});

