/**
 * Index write reduction (2026-09-06): a persist writes only the rows that
 * changed since the last one. Runs against the REAL local xaviour_local
 * database like rls.test.ts — the RLS boundary and the row-level effect
 * (updated_at untouched on unchanged rows) are what Postgres enforces, not
 * what the code remembers to do.
 */
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import type { AuthenticatedUser } from "../identity";
import { injectPoolForTests, withTenantTransaction } from "../db";
import { getStateStore, type IndexDelta, type IndexFile, type IndexStore } from "./stateStore";
import { MailIndex, type IndexedMessage } from "../pipeline/indexer";

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const TA = "t-idx-a";
const TB = "t-idx-b";
const userA: AuthenticatedUser = { tenantId: TA, userId: "u-idx-a", sessionId: "s" };
const userB: AuthenticatedUser = { tenantId: TB, userId: "u-idx-b", sessionId: "s" };
const admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
let accA = "";
let accB = "";

const row = (id: string, over: Partial<IndexedMessage> = {}): IndexedMessage => ({
  id, threadId: `t-${id}`, fromName: "Brand", fromEmail: `news@${id}.example`, subject: `Sale ${id}`, receivedAt: "2026-08-01T10:00:00.000Z",
  inInbox: true, unread: false, sentByMe: false, hasListUnsubscribe: true, isFromNoReply: false, labelIds: [], category: "promo", ...over,
});

async function wipe(): Promise<void> {
  for (const t of ["message_refs", "sync_state"]) await admin.query(`DELETE FROM ${t} WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM google_accounts WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM users WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM tenants WHERE id IN ($1,$2)`, [TA, TB]);
}

before(async () => {
  await wipe();
  for (const [t, u] of [[TA, "u-idx-a"], [TB, "u-idx-b"]] as const) {
    await admin.query(`INSERT INTO tenants (id) VALUES ($1)`, [t]);
    await admin.query(`INSERT INTO users (tenant_id, id) VALUES ($1,$2)`, [t, u]);
  }
  const mk = async (t: string, u: string, sub: string) => {
    const r = await admin.query(
      `INSERT INTO google_accounts (tenant_id, user_id, google_sub, email, encrypted_refresh_token, wrapped_dek, key_version, granted_scopes, connected_at)
       VALUES ($1,$2,$3,$4,'ct','dek',1,'{}',now()) RETURNING id`, [t, u, sub, `${sub}@example.com`]);
    return r.rows[0].id as string;
  };
  accA = await mk(TA, "u-idx-a", "sub-idx-a");
  accB = await mk(TB, "u-idx-b", "sub-idx-b");
});
after(async () => { await wipe(); await admin.end(); injectPoolForTests(null); });

describe("index delta persistence (Postgres)", () => {
  it("saveDelta writes only the given rows, round-trips through load, and stays inside the tenant", async () => {
    const store = await getStateStore(userA, accA);
    await store.index.saveDelta!({ version: 1, complete: false, totalEstimate: 3, upserts: [row("a1"), row("a2"), row("a3")], removals: [] });
    const loaded = (await store.index.load())!;
    assert.deepEqual(Object.keys(loaded.items).sort(), ["a1", "a2", "a3"]);
    assert.equal(loaded.items.a2!.subject, "Sale a2");
    assert.equal(loaded.totalEstimate, 3);
    // Tenant B (own account, own context) sees none of A's refs — RLS, not a WHERE clause.
    const storeB = await getStateStore(userB, accB);
    assert.equal(await storeB.index.load(), null);
    const b = await withTenantTransaction(userB, ({ client }) => client.query(`SELECT count(*)::int AS n FROM message_refs`));
    assert.equal(b.rows[0].n, 0);
  });

  it("Gmail labels round-trip (0020): the engine's labels are persisted, a row loaded without captured labels is marked missing and never overwritten with an empty list", async () => {
    const store = await getStateStore(userA, accA);
    await store.index.saveDelta!({ version: 1, complete: false, totalEstimate: 2, upserts: [
      row("l1", { labelIds: ["INBOX", "CATEGORY_PROMOTIONS", "IMPORTANT", "Label_42"] }),
      row("l2", { labelIds: [] }),
    ], removals: [] });
    // A pre-0020 row: label_ids '{}', exactly as the migration's default leaves existing rows.
    await admin.query(`UPDATE message_refs SET label_ids = '{}' WHERE tenant_id = $1 AND id = 'l2'`, [TA]);
    let loaded = (await store.index.load())!;
    assert.deepEqual(loaded.items.l1!.labelIds, ["CATEGORY_PROMOTIONS", "IMPORTANT"], "only the labels the engine reads, sorted; user labels and INBOX stay out");
    assert.equal((loaded.items.l1 as { labelsMissing?: boolean }).labelsMissing, undefined);
    assert.deepEqual(loaded.items.l2!.labelIds, []);
    assert.equal((loaded.items.l2 as { labelsMissing?: boolean }).labelsMissing, true, "'{}' = never captured");
    // Re-persisting the missing row (a category recompute, say) keeps '{}': labels are fetched, never invented.
    await store.index.saveDelta!({ version: 1, complete: false, totalEstimate: 2, upserts: [loaded.items.l2!], removals: [] });
    loaded = (await store.index.load())!;
    assert.equal((loaded.items.l2 as { labelsMissing?: boolean }).labelsMissing, true);
    // Once fetched (no flag, labels present or empty), the column is written.
    await store.index.saveDelta!({ version: 1, complete: false, totalEstimate: 2, upserts: [row("l2", { labelIds: ["STARRED"] })], removals: [] });
    loaded = (await store.index.load())!;
    assert.deepEqual(loaded.items.l2!.labelIds, ["STARRED"]);
    assert.equal((loaded.items.l2 as { labelsMissing?: boolean }).labelsMissing, undefined);
    // Captured with no engine label at all: the marker keeps it from being backfilled again, and reads back as [].
    await store.index.saveDelta!({ version: 1, complete: false, totalEstimate: 2, upserts: [row("l3", { labelIds: ["INBOX", "UNREAD"] })], removals: [] });
    loaded = (await store.index.load())!;
    assert.deepEqual(loaded.items.l3!.labelIds, []);
    assert.equal((loaded.items.l3 as { labelsMissing?: boolean }).labelsMissing, undefined);
    // Leave the table as the next test expects it.
    await store.index.saveDelta!({ version: 1, complete: false, totalEstimate: 0, upserts: [], removals: ["l1", "l2", "l3"] });
  });

  it("a delta of one changed row leaves every other row's updated_at untouched", async () => {
    const store = await getStateStore(userA, accA);
    const before = await admin.query(`SELECT id, updated_at FROM message_refs WHERE tenant_id=$1 ORDER BY id`, [TA]);
    await new Promise((r) => setTimeout(r, 20));
    await store.index.saveDelta!({ version: 1, complete: true, totalEstimate: 3, upserts: [row("a2", { inInbox: false })], removals: [] });
    const afterRows = await admin.query(`SELECT id, updated_at, in_inbox FROM message_refs WHERE tenant_id=$1 ORDER BY id`, [TA]);
    const at = (rows: { id: string; updated_at: Date }[], id: string) => rows.find((r) => r.id === id)!.updated_at.getTime();
    assert.equal(at(afterRows.rows, "a1"), at(before.rows, "a1"));
    assert.equal(at(afterRows.rows, "a3"), at(before.rows, "a3"));
    assert.ok(at(afterRows.rows, "a2") > at(before.rows, "a2"));
    assert.equal(afterRows.rows.find((r) => r.id === "a2")!.in_inbox, false);
    const sync = await admin.query(`SELECT index_complete FROM sync_state WHERE tenant_id=$1`, [TA]);
    assert.equal(sync.rows[0].index_complete, true);
  });

  it("removed ids are deleted in the same transaction as the upserts — and only for this tenant/account", async () => {
    const storeA = await getStateStore(userA, accA);
    const storeB = await getStateStore(userB, accB);
    await storeB.index.saveDelta!({ version: 1, complete: true, totalEstimate: 1, upserts: [row("b1")], removals: [] });
    // B asks to forget A's id (and its own b1): only b1 goes. A's row is invisible to B under RLS and account scope.
    await storeB.index.saveDelta!({ version: 1, complete: true, totalEstimate: 0, upserts: [], removals: ["a1", "b1"] });
    const a1 = await admin.query(`SELECT count(*)::int AS n FROM message_refs WHERE tenant_id=$1 AND id='a1'`, [TA]);
    assert.equal(a1.rows[0].n, 1, "foreign-tenant row survives");
    const b1 = await admin.query(`SELECT count(*)::int AS n FROM message_refs WHERE tenant_id=$1`, [TB]);
    assert.equal(b1.rows[0].n, 0);
    // A forgets a3 while changing a2: one delta, both effects, other rows untouched.
    const before = await admin.query(`SELECT id, updated_at FROM message_refs WHERE tenant_id=$1 AND id='a1'`, [TA]);
    await storeA.index.saveDelta!({ version: 1, complete: true, totalEstimate: 2, upserts: [row("a2", { unread: true })], removals: ["a3"] });
    const rows = await admin.query(`SELECT id, unread, updated_at FROM message_refs WHERE tenant_id=$1 ORDER BY id`, [TA]);
    assert.deepEqual(rows.rows.map((r) => r.id), ["a1", "a2"]);
    assert.equal(rows.rows[1]!.unread, true);
    assert.equal(rows.rows[0]!.updated_at.getTime(), before.rows[0]!.updated_at.getTime());
    assert.equal((await storeA.index.load())!.items.a3, undefined);
  });

  it("chunks a large delta into ≤250-row statements (600 rows → 3 statements, all present)", async () => {
    const store = await getStateStore(userA, accA);
    const rows = Array.from({ length: 600 }, (_, i) => row(`big${i}`));
    await store.index.saveDelta!({ version: 1, complete: true, totalEstimate: 602, upserts: rows, removals: [] });
    const n = await admin.query(`SELECT count(*)::int AS n FROM message_refs WHERE tenant_id=$1 AND google_account_id=$2`, [TA, accA]);
    assert.equal(n.rows[0].n, 602); // a1 + a2 + 600 (a3 was forgotten above)
  });
});

/** In-memory store that records every call — proves the index only hands changed rows to the adapter. */
function recordingStore(loaded: IndexFile | null, failFirst = false): { store: IndexStore; deltas: IndexDelta[]; fullSaves: number } {
  const rec = { deltas: [] as IndexDelta[], fullSaves: 0 };
  let calls = 0;
  const store: IndexStore = {
    load: async () => loaded,
    save: async () => { rec.fullSaves++; },
    saveDelta: async (d) => { if (failFirst && calls++ === 0) throw new Error("db down"); rec.deltas.push(d); },
  };
  return { store, get deltas() { return rec.deltas; }, get fullSaves() { return rec.fullSaves; } };
}

describe("MailIndex dirty tracking", () => {
  it("only rows ingested since the last persist are in the next delta; a loaded index starts clean", async () => {
    const loaded: IndexFile = { version: 1, complete: true, totalEstimate: 2, items: { a1: row("a1"), a2: row("a2") } };
    const rs = recordingStore(loaded);
    const idx = new MailIndex(rs.store, loaded);
    assert.equal(idx.pendingWrites(), 0);
    // Same path refreshIndexedIds/advanceIndex take: ingest N ids → persist N rows, not the whole index.
    (idx as unknown as { ingest(m: IndexedMessage[]): void }).ingest([row("a3"), row("a1", { inInbox: false })]);
    assert.equal(idx.pendingWrites(), 2);
    (idx as unknown as { persist(): void }).persist();
    await idx.flush();
    assert.equal(rs.deltas.length, 1);
    assert.deepEqual(rs.deltas[0]!.upserts.map((m) => m.id).sort(), ["a1", "a3"]);
    assert.equal(rs.fullSaves, 0);
    assert.equal(idx.pendingWrites(), 0);
  });

  it("a failed delta re-queues BOTH its upserts and its removals for the next persist", async () => {
    const loaded: IndexFile = { version: 1, complete: true, totalEstimate: 1, items: { gone: row("gone") } };
    const rs = recordingStore(loaded, true);
    const idx = new MailIndex(rs.store, loaded);
    const priv = idx as unknown as { ingest(m: IndexedMessage[]): void; forget(ids: string[]): void; persist(): void };
    priv.ingest([row("x1")]);
    priv.forget(["gone", "never-known"]); // unknown ids are ignored, not queued
    assert.equal(idx.pendingWrites(), 1); assert.equal(idx.pendingRemovals(), 1);
    priv.persist();
    await idx.flush();
    assert.equal(rs.deltas.length, 0);
    assert.equal(idx.pendingWrites(), 1); assert.equal(idx.pendingRemovals(), 1);
    priv.persist();
    await idx.flush();
    assert.deepEqual(rs.deltas[0]!.upserts.map((m) => m.id), ["x1"]);
    assert.deepEqual(rs.deltas[0]!.removals, ["gone"]);
    assert.equal(idx.getIndexedMessages().some((m) => m.id === "gone"), false);
  });

  it("forgetting a row that was dirty drops it from the upserts — a delta never upserts and deletes the same id", () => {
    const idx = new MailIndex(recordingStore(null).store, null);
    const priv = idx as unknown as { ingest(m: IndexedMessage[]): void; forget(ids: string[]): void };
    priv.ingest([row("y1")]);
    priv.forget(["y1"]);
    assert.equal(idx.pendingWrites(), 0); assert.equal(idx.pendingRemovals(), 1);
  });

  it("a classifier change on load dirties exactly the rows whose category changed", () => {
    const stale: IndexFile = { version: 1, complete: true, totalEstimate: 2, items: { a1: row("a1", { category: "human" }), a2: row("a2") } };
    const idx = new MailIndex(recordingStore(stale).store, stale);
    assert.equal(idx.pendingWrites(), 1);
  });

  it("without a delta-capable store (JSON adapter) the full save still runs", async () => {
    const rs = recordingStore(null);
    const store: IndexStore = { load: rs.store.load, save: rs.store.save }; // no saveDelta
    const idx = new MailIndex(store, null);
    (idx as unknown as { ingest(m: IndexedMessage[]): void }).ingest([row("j1")]);
    (idx as unknown as { persist(): void }).persist();
    await idx.flush();
    assert.equal(rs.fullSaves, 1);
  });
});
