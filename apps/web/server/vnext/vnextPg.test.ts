/**
 * vNext web binding over the REAL local database (xaviour_local only): the loader (server/vnext/data.ts) reads the
 * vNext store as the RLS-bound xaviour_app role, exactly as the /api/vnext routes do. Setup and teardown use the admin
 * connection on namespaced test tenants (t-vnx-*), wiped before and after. Skipped, loudly, when the local database or
 * the local-only vNext tables are not there. Proves: each user gets only their own account's data, across tenants (row
 * security) and inside one tenant (the session's own account); no account means "not connected"; a new pull rebuilds.
 * Inside tenant 1, only user a has stored events: vNext event ids are per account replay order while the table's key is
 * (tenant_id, id), so a second account with events in the same tenant cannot be stored today (see the HANDOVER).
 */
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { handleStored } from "../../../../vnext/src/api/storedSystem.ts";
import { injectPoolForTests, withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "../identity";
import { loadUserSystem, resetVnextCacheForTests, withUserLock } from "./data";
import { setStateTablesPresentForTests } from "./stateData";
import { engineSendPort } from "./engineSendPort";
import { handleVnextApi, type VnextDeps } from "./http";

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const APP_URL = process.env.XAVIOUR_LOCAL_APP_DATABASE_URL ?? "postgres://xaviour_app@localhost:5432/xaviour_local";
for (const u of [ADMIN_URL, APP_URL]) {
  const p = new URL(u);
  if (!["localhost", "127.0.0.1", "::1"].includes(p.hostname) || p.pathname !== "/xaviour_local") throw new Error(`vnextPg.test refuses ${p.hostname}${p.pathname}: local xaviour_local only`);
}

const T1 = "t-vnx-1", T2 = "t-vnx-2";
const UA: AuthenticatedUser = { tenantId: T1, userId: "u-vnx-a", sessionId: "s" };
const UB: AuthenticatedUser = { tenantId: T1, userId: "u-vnx-b", sessionId: "s" };
const UC: AuthenticatedUser = { tenantId: T2, userId: "u-vnx-c", sessionId: "s" };
const UD: AuthenticatedUser = { tenantId: T2, userId: "u-vnx-d", sessionId: "s" }; // no connected account
const admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
const acc: Record<string, string> = {};
let available = false;

async function wipe(): Promise<void> {
  for (const t of ["vnext_items", "vnext_links", "vnext_situations", "vnext_events", "vnext_source_cursors", "google_accounts", "users"]) await admin.query(`DELETE FROM ${t} WHERE tenant_id IN ($1,$2)`, [T1, T2]);
  await admin.query("DELETE FROM tenants WHERE id IN ($1,$2)", [T1, T2]);
}
let seq = 0;
async function addEvent(u: AuthenticatedUser, title: string): Promise<void> {
  seq++;
  const n = (await admin.query("SELECT count(*)::int AS n FROM vnext_events WHERE tenant_id = $1 AND google_account_id = $2", [u.tenantId, acc[u.userId]])).rows[0].n + 1;
  await admin.query(
    `INSERT INTO vnext_events (tenant_id, google_account_id, id, dedupe_key, source, type, object_id, container_id, revision, occurred_at, observed_at, author, participants, title, category)
     VALUES ($1,$2,$3,$4,'gmail','message.received',$5,$6,'1',$7,now(),$8,$9,$10,'human')`,
    [u.tenantId, acc[u.userId], `evt-${n}`, `vnx-${u.userId}-${seq}`, `gmvnx${seq}a1b2`, `thvnx${seq}c3d4`, new Date(Date.UTC(2026, 9, 4, 9, seq)), `person${seq}@corp.example`, [`${u.userId}@vnx.example`], title],
  );
}

before(async () => {
  try {
    const r = await admin.query("SELECT to_regclass('public.vnext_events') AS t");
    available = r.rows[0].t !== null;
  } catch { available = false; }
  if (!available) { console.warn("[vnextPg.test] SKIPPED: local database or the local-only vNext tables (vnext/migrations/0016) not available"); return; }
  await wipe();
  for (const t of [T1, T2]) await admin.query("INSERT INTO tenants (id) VALUES ($1)", [t]);
  for (const u of [UA, UB, UC, UD]) await admin.query("INSERT INTO users (tenant_id, id) VALUES ($1,$2)", [u.tenantId, u.userId]);
  for (const u of [UA, UB, UC]) {
    acc[u.userId] = (await admin.query(
      `INSERT INTO google_accounts (tenant_id, user_id, google_sub, email, encrypted_refresh_token, wrapped_dek, key_version, granted_scopes, connected_at)
       VALUES ($1,$2,$3,$4,'ct','dek',1,'{}',now()) RETURNING id`, [u.tenantId, u.userId, `sub-${u.userId}`, `${u.userId}@vnx.example`])).rows[0].id;
    await admin.query(
      `INSERT INTO vnext_source_cursors (tenant_id, google_account_id, history_id, backfill_complete, verified_at, verified_until) VALUES ($1,$2,'1',true,now() - interval '1 hour',now() - interval '40 minutes')`,
      [u.tenantId, acc[u.userId]]);
  }
  await addEvent(UA, "Alpha renewal question"); await addEvent(UA, "Alpha board pack");
  await addEvent(UC, "Charlie audit question");
  injectPoolForTests(new Pool({ connectionString: APP_URL, max: 2 }));
  resetVnextCacheForTests();
  // These cases prove the SHADOW path (0016 tables). 0017 exists locally since 2026-10-06; the durable path has its own test.
  setStateTablesPresentForTests(false);
});

after(async () => {
  if (available) await wipe();
  await admin.end();
  injectPoolForTests(null);
  resetVnextCacheForTests();
  setStateTablesPresentForTests(null);
});

/** A test that needs the local database: skipped at run time (setup decides) rather than at definition time. */
const live = (name: string, fn: () => Promise<void>) => it(name, async (t) => { if (!available) { t.skip("no local vNext tables"); return; } await fn(); });

type Card = { situationId: string; version: number; title: string; primaryAction: { action: string } | null };
async function titles(u: AuthenticatedUser): Promise<string[]> {
  const s = await withUserLock(u, () => loadUserSystem(u));
  assert.ok(s, `${u.userId} has a system`);
  const c = handleStored(s.sys, s.session, "GET", "/api/vnext/situations", null).body as { situations: Card[] };
  return c.situations.map((x) => x.title).sort();
}

describe("vNext loader over the local database (RLS-bound role)", () => {
  live("each user gets only their own account's Situations: across tenants and inside one tenant", async () => {
    assert.deepEqual(await titles(UA), ["Alpha board pack", "Alpha renewal question"]);
    assert.deepEqual(await titles(UB), [], "same tenant, own account with nothing stored: an empty canvas, never a's");
    assert.deepEqual(await titles(UC), ["Charlie audit question"]);
  });

  live("row security: another tenant's session reads none of tenant 1's vNext rows, even naming its account id", async () => {
    const named = await withTenantTransaction(UC, ({ client }) => client.query("SELECT count(*)::int AS n FROM vnext_events WHERE google_account_id = $1", [acc[UA.userId]]));
    assert.equal(named.rows[0].n, 0);
    const all = await withTenantTransaction(UC, ({ client }) => client.query("SELECT DISTINCT tenant_id FROM vnext_events"));
    assert.deepEqual(all.rows.map((r: { tenant_id: string }) => r.tenant_id), [T2]);
  });

  live("inside one tenant, row security alone would not separate users: the loader's own-account choice does", async () => {
    // Documents why data.ts selects the account by the session user: the vNext policies are tenant-only.
    const sameTenant = await withTenantTransaction(UB, ({ client }) => client.query("SELECT count(*)::int AS n FROM vnext_events WHERE google_account_id = $1", [acc[UA.userId]]));
    assert.equal(sameTenant.rows[0].n, 2, "the policy is per tenant");
    assert.ok((await titles(UB)).every((t) => !t.startsWith("Alpha")), "yet b's system never holds a's data");
  });

  live("a user with no connected account gets 'not connected', never someone else's data", async () => {
    assert.equal(await withUserLock(UD, () => loadUserSystem(UD)), null);
    const deps: VnextDeps = { env: { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: `${T2}:u-vnx-d` }, apiUser: async () => UD, pageUser: async () => UD, load: (u) => loadUserSystem(u), sendPort: (u) => engineSendPort(u, null), prepare: async () => "skipped" as const, recovery: () => ({ resolve: async (_s: string, sends: { id: string }[]) => ({ outcomes: sends.map((x) => ({ id: x.id, as: "failed" as const })), refused: [] }) }), sync: async () => ({ state: "idle" as const, checkedAt: null, lastError: null, firstRead: false, since: null, progress: null, backfillComplete: true }), journal: () => ({ appendAction: async () => ({ id: "", seq: 0 }), recordLiveResolution: async () => {} }), now: Date.now, webDir: "/nonexistent" };
    const r = await handleVnextApi(new Request("http://localhost:3000/api/vnext/situations"), deps);
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), { error: "Not connected", reconnectRequired: true });
  });

  live("end to end over HTTP: the stale lease shows as not current; a decision holds until a new pull rebuilds the system, after which the old card is refused", async () => {
    resetVnextCacheForTests();
    const deps: VnextDeps = { env: { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: `${T1}:u-vnx-a` }, apiUser: async () => UA, pageUser: async () => UA, load: (u) => loadUserSystem(u), sendPort: (u) => engineSendPort(u, null), prepare: async () => "skipped" as const, recovery: () => ({ resolve: async (_s: string, sends: { id: string }[]) => ({ outcomes: sends.map((x) => ({ id: x.id, as: "failed" as const })), refused: [] }) }), sync: async () => ({ state: "idle" as const, checkedAt: null, lastError: null, firstRead: false, since: null, progress: null, backfillComplete: true }), journal: () => ({ appendAction: async () => ({ id: "", seq: 0 }), recordLiveResolution: async () => {} }), now: Date.now, webDir: "/nonexistent" };
    const get = async () => (await (await handleVnextApi(new Request("http://localhost:3000/api/vnext/situations"), deps)).json()) as { header: { sources: { state: string }[]; liveNow: unknown[] }; situations: Card[] };
    const first = await get();
    assert.equal(first.header.sources[0]!.state, "not_current", "the recorded lease ended 40 minutes ago and is not renewed");
    assert.deepEqual(first.header.liveNow, []);
    const out = JSON.stringify(first);
    assert.doesNotMatch(out, /gmvnx\d+a1b2|thvnx\d+c3d4/, "no Gmail id reaches the client");
    const card = first.situations.find((s) => s.primaryAction?.action === "mark_read")!;
    const post = await handleVnextApi(new Request(`http://localhost:3000/api/vnext/situations/${card.situationId}/decision`, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000" }, body: JSON.stringify({ action: "mark_read", version: card.version }) }), deps);
    assert.equal(post.status, 200);
    const held = (await get()).situations.find((s) => s.situationId === card.situationId)!;
    assert.notEqual(held.version, card.version, "the decision is held in the cached system");
    await addEvent(UA, "Alpha new message after a pull");
    const rebuilt = await get();
    assert.ok(rebuilt.situations.some((s) => s.title === "Alpha new message after a pull"), "a new stored event rebuilds the system");
    // The card a tab still holds from before the rebuild can never match a rebuilt version: refused as stale.
    const late = await handleVnextApi(new Request(`http://localhost:3000/api/vnext/situations/${card.situationId}/decision`, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000" }, body: JSON.stringify({ action: "mark_read", version: held.version }) }), deps);
    assert.equal(late.status, 409);
    assert.deepEqual(((await late.json()) as { reasons: string[] }).reasons, ["STALE_VERSION"]);
    assert.ok(rebuilt.situations.every((s) => s.version > held.version));
  });
});
