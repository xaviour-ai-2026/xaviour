/**
 * The proposed 0017 schema with the real store code, on the LOCAL database, inside ONE transaction that is always rolled
 * back (nothing is applied). The proposal is applied in the transaction, then everything runs as the runtime role
 * xaviour_app under FORCE RLS with the tenant and user set, as apps/web's withTenantTransaction does:
 * a real shadow run is written through PgStateStore, read back, rebuilt, and must project exactly as in memory; the
 * journal, a Live Now resolution, a confirmed identity and an unknown send survive; a second user of the same tenant
 * reads none of it. Skipped, loudly, when the local database is not reachable.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildStoredSystem } from "../../src/api/storedSystem.ts";
import { handle } from "../../src/api/handler.ts";
import type { SituationProjection } from "../../src/clientProjection.ts";
import { indexOf, journalEntryFor, rebuild, snapshotState } from "../../src/state/durable.ts";
import { PgStateStore } from "../../src/state/pgStateStore.ts";
import type { Session } from "../../src/types.ts";
import type { Sys } from "../../src/system.ts";
import { SELF } from "../gmailFixtures.ts";
import { at, storedRun } from "./runFixture.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const URL_ = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const SQL = readFileSync(path.join(here, "../../../apps/web/db/migrations/0017_vnext_state.sql"), "utf8");
const A: Session = { tenantId: "t-st-1", userId: "u-st-a" }, B: Session = { tenantId: "t-st-1", userId: "u-st-b" };
const NOW = new Date(at(5)).toISOString();
const list = (sys: Sys, s: Session) => (handle(sys, s, "GET", "/api/vnext/situations", null).body as { situations: SituationProjection[] }).situations;
const shape = (x: SituationProjection) => `${x.title}|${x.section}|${x.attentionLevel}|${x.reasonCode}|${x.nextMoveOwner}`;

test("3D Postgres round trip of durable state under user-level RLS (proposed 0017, rolled back)", async (t) => {
  const u = new URL(URL_);
  if (!["localhost", "127.0.0.1", "::1"].includes(u.hostname) || u.pathname !== "/xaviour_local") throw new Error("local xaviour_local only");
  const c = new pg.Client({ connectionString: URL_ });
  try { await c.connect(); } catch { t.skip("local database not reachable"); return; }
  const as = async (s: Session) => {
    await c.query("RESET ROLE"); await c.query("SET LOCAL ROLE xaviour_app");
    await c.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)", [s.tenantId, s.userId]);
  };
  try {
    await c.query("BEGIN");
    await c.query(SQL);
    await c.query("INSERT INTO tenants (id) VALUES ('t-st-1')");
    for (const s of [A, B]) await c.query("INSERT INTO users (tenant_id, id) VALUES ($1, $2)", [s.tenantId, s.userId]);
    const accountOf = async (s: Session, email: string) => String((await c.query("INSERT INTO google_accounts (tenant_id, user_id, google_sub, email, encrypted_refresh_token, wrapped_dek, key_version, granted_scopes, connected_at) VALUES ($1,$2,$3,$4,'ct','dek',1,'{}',now()) RETURNING id", [s.tenantId, s.userId, `sub-${s.userId}`, email])).rows[0].id);
    const accA = await accountOf(A, SELF), accB = await accountOf(B, "b@st.example");
    for (const [s, acc] of [[A, accA], [B, accB]] as const) await c.query("INSERT INTO vnext_enrollment (tenant_id, user_id, google_account_id) VALUES ($1,$2,$3)", [s.tenantId, s.userId, acc]);

    // The shadow run as user a's own data (tenant, user and account rewritten), processed in memory, then persisted.
    const data = await storedRun();
    data.events = data.events.map((e) => ({ ...e, event: { ...e.event, tenantId: A.tenantId, providerRef: { ...e.event.providerRef, accountId: accA } } }));
    const live = buildStoredSystem({ session: A, accountId: accA, accountEmail: SELF, now: NOW, data });
    const { state, ids } = snapshotState(live, [{ accountId: accA, email: SELF }]);
    await as(A);
    const store = new PgStateStore(c, A);
    for (const e of state.events) assert.ok(await store.appendEvent(e), "stored");
    assert.equal(await store.appendEvent(state.events[0]!), null, "the same provider event twice is stored once");
    for (const r of state.readings) await store.saveReading(r);
    for (const ev of state.evidence) await store.saveEvidence(ev);
    for (const s of state.sources) await store.saveSource(s);
    await store.confirmIdentity("Sam.Home@Personal.example");
    await store.writeIndex(indexOf(live, ids));

    // The user acts; the binding journals what was applied (here: "Later" on REQ-4471).
    const before = await store.fingerprint();
    const loaded = await store.loadUserState();
    const built = rebuild(loaded, { now: NOW });
    const req = list(built.sys, A).find((x) => x.title.includes("REQ-4471"))!;
    const until = new Date(at(120)).toISOString();
    assert.equal(handle(built.sys, A, "POST", `/api/vnext/situations/${req.situationId}/decision`, { action: "defer", version: req.version, until }).status, 200);
    await store.appendAction(journalEntryFor(built.sys, built.ids, built.maxSeq, req.situationId, "decision", { action: "defer", until }, req.version)!);
    assert.notEqual(await store.fingerprint(), before, "a decision changes the fingerprint: other tasks rebuild");

    // Restart: everything back from the database alone.
    const after = await store.loadUserState();
    assert.deepEqual(after.selfIdentities, ["sam.home@personal.example"]);
    assert.equal(after.events.length, state.events.length);
    const rebuilt = rebuild(after, { now: NOW });
    const expected = list(rebuild(state, { now: NOW }).sys, A).map(shape).filter((x) => !x.includes("REQ-4471"));
    assert.deepEqual(list(rebuilt.sys, A).map(shape).filter((x) => !x.includes("REQ-4471")).sort(), expected.sort(), "every other card rebuilds exactly");
    const reqAfter = list(rebuilt.sys, A).find((x) => x.title.includes("REQ-4471"))!;
    assert.deepEqual([reqAfter.section, reqAfter.reasonCode], ["Waiting", "DEFERRED"], "the journaled decision survived the restart");
    assert.deepEqual(rebuilt.report.skipped, []);

    // Sends: an unfinished record is resumed, a finished one never stands in for a new send; one driver; one-way status.
    const anchor = state.events.find((e) => e.event.providerRef.objectId === "m1")!;
    const sendOf = (hash: string) => store.beginSend({ accountId: accA, situationKey: anchor.id, anchorEventId: anchor.id, contentHash: hash.repeat(64), contextVersion: 1 });
    const done = await sendOf("e");
    assert.equal((await sendOf("e")).id, done.id, "approving the same text to the same message again resumes the unfinished send");
    assert.equal(await store.claimSend(done.id, "task-1"), true);
    assert.equal(await store.claimSend(done.id, "task-2"), false, "a second process cannot drive the same send");
    await store.updateSend(done.id, { status: "executed", draftProposalId: "00000000-0000-4000-8000-00000000000a", sendProposalId: "00000000-0000-4000-8000-00000000000b", sentMessageId: "sent-1" });
    await store.updateSend(done.id, { status: "failed", sendProposalId: "00000000-0000-4000-8000-00000000000c" });
    const row = (await store.loadUserState()).sends.find((x) => x.id === done.id)!;
    assert.deepEqual([row.status, row.sendProposalId], ["executed", "00000000-0000-4000-8000-00000000000b"], "status only moves forward; proposal ids are written once");
    assert.notEqual((await sendOf("e")).id, done.id, "a finished send never stands in for a new one");
    // A write is refused when another process holds the claim; an unknown send closes only on reconciliation.
    const stuck = await sendOf("9");
    assert.equal(await store.claimSend(stuck.id, "task-1"), true);
    assert.equal(await store.updateSend(stuck.id, { status: "sending" }, "task-2"), false, "not the claim holder: nothing written");
    assert.equal(await store.updateSend(stuck.id, { status: "unknown" }, "task-1"), true);
    await store.updateSend(stuck.id, { status: "failed", reason: "CONFIRMATION_REFUSED" }, "task-1");
    assert.equal((await store.loadUserState()).sends.find((x) => x.id === stuck.id)!.status, "unknown", "an unknown send is not closed by a plain failure");
    await store.updateSend(stuck.id, { status: "failed", reason: "RECONCILED_NOT_SENT" }, "task-1");
    assert.equal((await store.loadUserState()).sends.find((x) => x.id === stuck.id)!.status, "failed", "reconciled from the engine's records: closed");
    // Reconciliation never overwrites a send someone holds; once the claim has lapsed it settles it.
    const held2 = await sendOf("7");
    await store.updateSend(held2.id, { status: "sending" });
    assert.equal(await store.claimSend(held2.id, "task-1"), true);
    assert.equal(await store.reconcileSend(held2.id, { status: "failed", reason: "RECONCILED_NOT_SENT" }), false, "claimed: not reconciled");
    assert.equal(await store.claimSend(held2.id, "task-1", -3600), true, "the claim lapses");
    assert.equal(await store.reconcileSend(held2.id, { status: "failed", reason: "RECONCILED_NOT_SENT" }), true);
    assert.equal((await store.loadSends()).find((x) => x.id === held2.id)!.status, "failed");
    const send = await sendOf("b");
    await store.updateSend(send.id, { status: "unknown", draftProposalId: "00000000-0000-4000-8000-000000000001", sendProposalId: "00000000-0000-4000-8000-000000000002", reason: "EXECUTION_OUTCOME_UNKNOWN" });
    const held = list(rebuild(await store.loadUserState(), { now: NOW }).sys, A).find((x) => x.title.includes("REQ-4471"))!;
    assert.equal(held.reasonCode, "SEND_OUTCOME");

    // User b, same tenant: none of it, through the same store code and RLS.
    await as(B);
    const other = await new PgStateStore(c, B).loadUserState();
    assert.deepEqual([other.events.length, other.readings.length, other.evidence.length, other.actions.length, other.sends.length, other.selfIdentities.length], [0, 0, 0, 0, 0, 0]);
    assert.deepEqual(other.accounts.map((x) => x.accountId), [accB], "only b's own account");
    // b naming a's row ids writes only b's rows (never a's), and RLS refuses a row claiming to be a's.
    await c.query("SAVEPOINT s");
    await assert.rejects(c.query("INSERT INTO vnext_self_identities (tenant_id, user_id, address, source) VALUES ($1, $2, 'x@st.example', 'user_confirmed')", [A.tenantId, A.userId]), /row-level security/);
    await c.query("ROLLBACK TO SAVEPOINT s");
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    await c.end();
  }
});
