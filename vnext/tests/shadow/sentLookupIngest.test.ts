/**
 * The Sent lookup inside the production-style ingest (src/state/ingest.ts, recovery 2026-11-05), over in-memory durable
 * state and scripted Gmail: an ambiguous sender is looked up once during the run, the answer is stored and replayed by
 * the rebuild (the canvas reads it, asks nothing), a later run asks nothing again, a failed lookup stores nothing and
 * the card says "couldn't check", and a store without the lookup table (no migration 0022) never looks anything up.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { handle } from "../../src/api/handler.ts";
import type { SituationProjection } from "../../src/clientProjection.ts";
import { GmailAdapter, type MessageMetadata } from "../../src/connectors/gmailAdapter.ts";
import { HttpGmailReadTransport, type RequestLogEntry } from "../../src/connectors/gmailTransport.ts";
import type { SentLookupRow } from "../../src/sentLookup.ts";
import { classifyMetadata } from "../../src/shadow/prefilter.ts";
import { rebuild } from "../../src/state/durable.ts";
import { ingestOnce, type IngestDeps } from "../../src/state/ingest.ts";
import { StubModel } from "../../src/stubModel.ts";
import type { Sys } from "../../src/system.ts";
import { fullPath, gmailMessage, historyPage, historyPath, listPath, MAILBOX, metadataScript, ScriptedFetch, SELF, type Script, type SynthMessage } from "../gmailFixtures.ts";
import { MemoryStateStore } from "./memoryStateStore.ts";

const SESSION = { tenantId: "t-sl", userId: "u-sl" };
const ACC = "22222222-2222-4222-8222-222222222222";
const T0 = "2026-10-06T10:00:00.000Z";
const NORA = "nora@harbourline.example";
const nora: SynthMessage = { id: "m9", threadId: "th9", from: `Nora Quay <${NORA}>`, to: [SELF], subject: "Quarterly volumes", at: "2026-10-05T08:00:00.000Z", body: "Hi Sam, could you share the pricing for next quarter?" };
const list = (sys: Sys) => (handle(sys, SESSION, "GET", "/api/vnext/situations", null).body as { situations: SituationProjection[] }).situations;

/** The in-memory store with the lookup table (as after migration 0022). */
class LookupStore extends MemoryStateStore {
  constructor() { super({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }], sentLookups: [] }); }
  async saveSentLookups(rows: SentLookupRow[]): Promise<void> {
    const keep = (this.state.sentLookups ?? []).filter((x) => !rows.some((r) => r.address === x.address));
    this.state.sentLookups = [...keep, ...structuredClone(rows)];
  }
}
function deps(store: MemoryStateStore, script: Script, lookup?: (a: string) => Promise<boolean>, now = T0): IngestDeps {
  const fetch = new ScriptedFetch(script);
  const log: RequestLogEntry[] = [];
  const transport = new HttpGmailReadTransport({ token: async () => "tok", fetchImpl: fetch.fetch, log, sleep: async () => {}, now: () => now });
  const adapter = new GmailAdapter(transport, { tenantId: SESSION.tenantId, userId: SESSION.userId, accountId: ACC, selfEmail: SELF, classify: classifyMetadata as (m: MessageMetadata) => string, now: () => now });
  const stub = new StubModel();
  return { account: { accountId: ACC, email: SELF }, tx: (fn) => fn(store), adapter, requestLog: log, now: () => now, read: async (text, tokens) => ({ out: stub.extract(text, tokens) }), ...(lookup ? { sentLookup: lookup } : {}) };
}
const script = (): Script => {
  const all = [...MAILBOX, nora];
  const s: Script = { "/profile": [{ status: 200, body: { emailAddress: SELF, historyId: "5000" } }], [listPath()]: [{ status: 200, body: { messages: all.map((m) => ({ id: m.id })) } }], ...metadataScript(all) };
  for (const m of all) s[fullPath(m.id)] = [{ status: 200, body: gmailMessage(m, "full") }];
  return s;
};
const noraCard = (sys: Sys) => list(sys).find((c) => c.title === "Quarterly volumes")!;

test("SLI1 one lookup per ambiguous sender during the run; the answer is stored, replayed, and the canvas asks nothing", async () => {
  const store = new LookupStore();
  const asked: string[] = [];
  const lookup = async (a: string) => { asked.push(a); return a === NORA; };
  const r = await ingestOnce(deps(store, script(), lookup));
  assert.deepEqual(asked, [NORA], "only the sender Xaviour cannot place (the customer was answered in the synced mail; the teammate shares the org)");
  assert.deepEqual(r.sentLookups, { candidates: 1, checked: 1, wrote: 1, failed: 0 });
  assert.deepEqual(store.state.sentLookups!.map((x) => [x.address, x.wrote]), [[NORA, true]]);
  // Restart: the rebuild reads the stored answer; projecting the canvas and every detail asks nothing.
  const built = rebuild(await store.loadUserState(), { now: T0 });
  const c = noraCard(built.sys);
  for (const s of list(built.sys)) handle(built.sys, SESSION, "GET", `/api/vnext/situations/${s.situationId}`, null);
  assert.deepEqual([c.relationship, c.engagement === "first_contact"], [{ basis: "history" }, false]);
  assert.equal(asked.length, 1, "no lookup on render");
  // The next run (no new mail) asks nothing: the answer is cached.
  const quiet: Script = { [historyPath("5000")]: [{ status: 200, body: historyPage([], "5001") }] };
  const r2 = await ingestOnce(deps(store, quiet, lookup, "2026-10-06T10:20:00.000Z"));
  assert.deepEqual([r2.sentLookups.candidates, asked.length], [0, 1]);
});

test("SLI2 a failed lookup stores nothing: the card says Xaviour couldn't check, and the next run asks again", async () => {
  const store = new LookupStore();
  let calls = 0;
  const r = await ingestOnce(deps(store, script(), async () => { calls++; throw new Error("rate_limited"); }));
  assert.deepEqual([r.sentLookups.failed, r.sentLookups.checked, store.state.sentLookups!.length, r.outcome], [1, 0, 0, "ok"], "the run itself still succeeds");
  const c = noraCard(rebuild(await store.loadUserState(), { now: T0 }).sys);
  assert.deepEqual([c.relationship, c.engagement, c.draft], [{ basis: "unknown" }, "uncertain", { state: "none", why: "RELATIONSHIP_UNKNOWN" }]);
  const quiet: Script = { [historyPath("5000")]: [{ status: 200, body: historyPage([], "5001") }] };
  await ingestOnce(deps(store, quiet, async () => { calls++; return false; }, "2026-10-06T10:20:00.000Z"));
  assert.deepEqual([calls, store.state.sentLookups!.map((x) => [x.address, x.wrote])], [2, [[NORA, false]]]);
  const after = noraCard(rebuild(await store.loadUserState(), { now: "2026-10-06T10:21:00.000Z" }).sys);
  assert.deepEqual([after.relationship, after.engagement], [{ basis: "none" }, "first_contact"]);
});

test("SLI3 a store without the lookup table (migration 0022 not applied) never looks anything up, and nothing is 'unknown'", async () => {
  const store = new MemoryStateStore({ session: SESSION, accounts: [{ accountId: ACC, email: SELF }] });
  let calls = 0;
  const r = await ingestOnce(deps(store, script(), async () => { calls++; return true; }));
  assert.deepEqual([calls, r.sentLookups.checked, "sentLookups" in store.state], [0, 0, false]);
  const c = noraCard(rebuild(await store.loadUserState(), { now: T0 }).sys);
  assert.deepEqual(c.relationship, { basis: "none" }, "as before: the synced mail alone");
});
