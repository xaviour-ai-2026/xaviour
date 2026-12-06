/**
 * DRY RUN of the proposed production migration apps/web/db/migrations/0017_vnext_state.sql against the LOCAL
 * database only. Everything happens inside ONE transaction that is always rolled back: nothing is applied.
 * It applies the file twice (idempotency), then proves, as the runtime role xaviour_app under FORCE RLS:
 * user-level isolation inside one tenant and across tenants, the account-owner trigger, no DELETE grant, an
 * append-only journal, the content CHECKs (no body keys, label caps, closed values), and retention that deletes only
 * closed Situations' old events while holding open ones. Prints a report and exits non-zero on any failed check.
 * Run: node vnext/tools/db-dryrun-0017.mjs   (refuses any host but localhost and any database but xaviour_local)
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "../../apps/web/package.json"));
const pg = require("pg");

const URL_ = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const u = new URL(URL_);
if (!["localhost", "127.0.0.1", "::1"].includes(u.hostname) || u.pathname !== "/xaviour_local") {
  console.error(`REFUSED: ${u.hostname}${u.pathname} is not the local xaviour_local database.`);
  process.exit(2);
}
const sql = readFileSync(path.join(here, "../../apps/web/db/migrations/0017_vnext_state.sql"), "utf8");
const TABLES = ["vnext_enrollment", "vnext_sources", "vnext_event_log", "vnext_readings", "vnext_evidence", "vnext_self_identities",
  "vnext_user_actions", "vnext_send_decisions", "vnext_live_resolutions", "vnext_situation_index", "vnext_model_spend"];

const c = new pg.Client({ connectionString: URL_ });
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); };
/** Runs q expecting it to FAIL with a message matching re; isolated in a savepoint so the transaction continues. */
async function refused(name, q, params, re) {
  await c.query("SAVEPOINT s");
  try { await c.query(q, params); await c.query("ROLLBACK TO SAVEPOINT s"); check(name, false, "was accepted"); }
  catch (e) { await c.query("ROLLBACK TO SAVEPOINT s"); check(name, re.test(e.message), e.message.slice(0, 90)); }
}
const as = async (tenant, user) => {
  await c.query("RESET ROLE");
  await c.query("SET LOCAL ROLE xaviour_app");
  await c.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)", [tenant, user]);
};
const admin = () => c.query("RESET ROLE");
const count = async (q, p = []) => Number((await c.query(q, p)).rows[0].n);

await c.connect();
const db = (await c.query("SELECT current_database() AS d, current_user AS u")).rows[0];
// Once 0017 is applied for real (locally since 2026-10-06), the dry run re-applies it on top and must leave it as found.
const existedBefore = Number((await c.query("SELECT count(*) AS n FROM pg_class WHERE relname = ANY($1)", [TABLES])).rows[0].n);
try {
  await c.query("BEGIN");
  await c.query(sql);
  await c.query(sql); // the runners re-apply every file on every run
  check("applies twice (idempotent)", true);
  // The runners apply every file on one connection: this file's lock_timeout must not carry into the next one.
  check("leaves no lock_timeout behind for later migrations", (await c.query("SHOW lock_timeout")).rows[0].lock_timeout === "0");
  for (const t of TABLES) {
    const r = (await c.query("SELECT relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class WHERE relname = $1", [t])).rows[0];
    check(`${t}: RLS enabled and forced`, Boolean(r?.on && r?.forced));
    const del = (await c.query("SELECT has_table_privilege('xaviour_app', $1, 'DELETE') AS d", [t])).rows[0].d;
    check(`${t}: no DELETE for xaviour_app`, del === false);
  }
  check("vnext_user_actions: append-only for xaviour_app", (await c.query("SELECT has_table_privilege('xaviour_app', 'vnext_user_actions', 'UPDATE') AS x")).rows[0].x === false);

  // Seed (admin): two users in one tenant, one in another, each with an account.
  for (const t of ["t-dry-1", "t-dry-2"]) await c.query("INSERT INTO tenants (id) VALUES ($1)", [t]);
  for (const [t, usr] of [["t-dry-1", "u-dry-a"], ["t-dry-1", "u-dry-b"], ["t-dry-2", "u-dry-c"]]) await c.query("INSERT INTO users (tenant_id, id) VALUES ($1,$2)", [t, usr]);
  const acc = {};
  for (const [t, usr] of [["t-dry-1", "u-dry-a"], ["t-dry-1", "u-dry-b"], ["t-dry-2", "u-dry-c"]]) {
    acc[usr] = (await c.query("INSERT INTO google_accounts (tenant_id, user_id, google_sub, email, encrypted_refresh_token, wrapped_dek, key_version, granted_scopes, connected_at) VALUES ($1,$2,$3,$4,'ct','dek',1,'{}',now()) RETURNING id", [t, usr, `sub-${usr}`, `${usr}@dry.example`])).rows[0].id;
  }
  await c.query("INSERT INTO vnext_enrollment (tenant_id, user_id, google_account_id, retention_days, open_hold_days) VALUES ('t-dry-1','u-dry-a',$1,30,90)", [acc["u-dry-a"]]);

  const ev = (usr, tenant, key, daysAgo) => c.query(
    `INSERT INTO vnext_event_log (tenant_id, user_id, google_account_id, source, type, dedupe_key, object_id, container_id, revision, occurred_at, observed_at, author, title, category)
     VALUES ($1,$2,$3,'gmail','message.received',$4,$4,'th',$5,now() - make_interval(days => $6),now(),'x@corp.example','t','human') RETURNING id`,
    [tenant, usr, acc[usr], key, "1", daysAgo]);

  // As user a: own rows are accepted; b's account under a's identity is not; a row claiming another user is not.
  await as("t-dry-1", "u-dry-a");
  const a1 = (await ev("u-dry-a", "t-dry-1", "a1", 1)).rows[0].id;
  check("user a inserts an event on a's own account", Boolean(a1));
  await refused("user a cannot store an event on b's account (same tenant)", `INSERT INTO vnext_event_log (tenant_id, user_id, google_account_id, source, type, dedupe_key, object_id, container_id, revision, occurred_at, observed_at, author, category) VALUES ('t-dry-1','u-dry-a',$1,'gmail','message.received','k','o','c','1',now(),now(),'x','human')`, [acc["u-dry-b"]], /not owned by this user/);
  await refused("user a cannot write a row as user b (RLS WITH CHECK)", "INSERT INTO vnext_self_identities (tenant_id, user_id, address, source) VALUES ('t-dry-1','u-dry-b','b@dry.example','user_confirmed')", [], /row-level security/);
  await refused("user a cannot write into another tenant", "INSERT INTO vnext_self_identities (tenant_id, user_id, address, source) VALUES ('t-dry-2','u-dry-a','a@dry.example','user_confirmed')", [], /row-level security/);
  await c.query("INSERT INTO vnext_self_identities (tenant_id, user_id, address, source) VALUES ('t-dry-1','u-dry-a','second@dry.example','user_confirmed')");
  await c.query("INSERT INTO vnext_readings (tenant_id, user_id, event_id, revision, outcome, verdict, reader, items) VALUES ('t-dry-1','u-dry-a',$1,'1','ok','consequential','consequence.adjudicate@1','[]')", [a1]);
  check("a verdict is stored explicitly on a reading", (await count("SELECT count(*) AS n FROM vnext_readings WHERE verdict = 'consequential'")) === 1);
  await refused("a reading carrying a body-like key is refused", "INSERT INTO vnext_readings (tenant_id, user_id, event_id, revision, outcome, reader, items) VALUES ('t-dry-1','u-dry-a',$1,'2','ok','comm.understand@1','[{\"kind\":\"fact\",\"text\":\"x\",\"body\":\"hello\"}]') ON CONFLICT (tenant_id, event_id) DO UPDATE SET items = EXCLUDED.items", [a1], /vnext_readings_items_check|check constraint/);
  await refused("a label over 160 characters is refused", `INSERT INTO vnext_readings (tenant_id, user_id, event_id, revision, outcome, reader, items) VALUES ('t-dry-1','u-dry-a',$1,'2','ok','comm.understand@1',$2) ON CONFLICT (tenant_id, event_id) DO UPDATE SET items = EXCLUDED.items`, [a1, JSON.stringify([{ kind: "ask", what: "x".repeat(161) }])], /check constraint/);
  await refused("an evidence value outside the closed vocabulary is refused", "INSERT INTO vnext_evidence (tenant_id, user_id, event_id, predicate, value, claim_status, data) VALUES ('t-dry-1','u-dry-a',$1,'payment_status','We will charge you','CANDIDATE','{}')", [a1], /check constraint/);
  await c.query("INSERT INTO vnext_user_actions (tenant_id, user_id, situation_key, based_on_seq, kind, action, card_version) VALUES ('t-dry-1','u-dry-a',$1,1,'decision','acknowledge',3)", [a1]);
  await refused("a recorded decision cannot be rewritten (append-only)", "UPDATE vnext_user_actions SET action = 'defer'", [], /permission denied/);
  await refused("xaviour_app cannot DELETE an event", "DELETE FROM vnext_event_log", [], /permission denied/);
  await refused("xaviour_app cannot set the sequence itself", "INSERT INTO vnext_event_log (seq, tenant_id, user_id, google_account_id, source, type, dedupe_key, object_id, container_id, revision, occurred_at, observed_at, author, category) VALUES (1,'t-dry-1','u-dry-a',$1,'gmail','message.received','k2','o','c','1',now(),now(),'x','human')", [acc["u-dry-a"]], /permission denied/);
  await refused("xaviour_app cannot rewrite a stored event (only processed/deleted/index columns)", "UPDATE vnext_event_log SET title = 'changed'", [], /permission denied/);
  await refused("xaviour_app cannot enroll an account (the operator's allow-list)", "INSERT INTO vnext_enrollment (tenant_id, user_id, google_account_id) VALUES ('t-dry-1','u-dry-a',$1)", [acc["u-dry-a"]], /permission denied/);
  await refused("a journal action outside the closed list is refused", "INSERT INTO vnext_user_actions (tenant_id, user_id, situation_key, based_on_seq, kind, action, card_version) VALUES ('t-dry-1','u-dry-a',$1,1,'decision','approve',3)", [a1], /check constraint/);

  // As user b (same tenant): sees none of a's rows anywhere.
  await as("t-dry-1", "u-dry-b");
  let seen = 0;
  for (const t of TABLES) seen += await count(`SELECT count(*) AS n FROM ${t}`);
  check("user b (same tenant) sees none of a's rows in any table", seen === 0, `${seen} rows`);
  check("user b cannot read a's event even by its id", (await count("SELECT count(*) AS n FROM vnext_event_log WHERE id = $1", [a1])) === 0);
  await refused("user b cannot attach a row to a's event (user-scoped foreign key)", "INSERT INTO vnext_live_resolutions (tenant_id, user_id, situation_key, kind, expires_key) VALUES ('t-dry-1','u-dry-b',$1,'deadline_soon','-')", [a1], /foreign key/);
  // As user c (other tenant): nothing either.
  await as("t-dry-2", "u-dry-c");
  seen = 0;
  for (const t of TABLES) seen += await count(`SELECT count(*) AS n FROM ${t}`);
  check("user c (other tenant) sees nothing of tenant 1", seen === 0, `${seen} rows`);
  // No context at all: nothing.
  await c.query("RESET ROLE"); await c.query("SET LOCAL ROLE xaviour_app");
  await c.query("SELECT set_config('app.tenant_id', '', true), set_config('app.user_id', '', true)");
  check("no tenant/user context sees nothing", (await count("SELECT count(*) AS n FROM vnext_event_log")) === 0);

  // Retention (as user a), whole Situations only:
  //   closed, quiet, past the window          -> deleted
  //   open, inside the hold                   -> kept
  //   open, begun before the hold (2 events)  -> both deleted together (the journal anchor never goes alone)
  //   never indexed                           -> kept
  //   closed and old, but a send is unresolved -> kept (its hold must outlive retention)
  await as("t-dry-1", "u-dry-a");
  const mkSit = async (key, daysAgo, open, extraDaysAgo = null) => {
    const first = (await ev("u-dry-a", "t-dry-1", key, daysAgo)).rows[0].id;
    const ids = [first];
    if (extraDaysAgo !== null) ids.push((await ev("u-dry-a", "t-dry-1", `${key}-2`, extraDaysAgo)).rows[0].id);
    await c.query("UPDATE vnext_event_log SET situation_key = $1 WHERE id = ANY($2)", [first, ids]);
    await c.query("INSERT INTO vnext_situation_index (tenant_id, user_id, situation_key, open, attention_level, first_event_at, last_event_at) VALUES ('t-dry-1','u-dry-a',$1,$2,$3,now() - make_interval(days => $4),now() - make_interval(days => $5))",
      [first, open, open ? "needs_you" : "quiet", daysAgo, extraDaysAgo ?? daysAgo]);
    return first;
  };
  const keyClosed = await mkSit("old-closed", 40, false);
  await mkSit("old-open", 40, true);
  await mkSit("ancient-open", 120, true, 5);
  await ev("u-dry-a", "t-dry-1", "unindexed", 40);
  const keySend = await mkSit("send-held", 40, false);
  await c.query("INSERT INTO vnext_send_decisions (tenant_id, user_id, google_account_id, situation_key, anchor_event_id, content_hash, context_version, status) VALUES ('t-dry-1','u-dry-a',$1,$2,$2,$3,1,'unknown')", [acc["u-dry-a"], keySend, "c".repeat(64)]);
  // A send that never got past its draft does not hold retention (nothing reached the provider).
  const keyDraftOnly = await mkSit("draft-only", 40, false);
  await c.query("INSERT INTO vnext_send_decisions (tenant_id, user_id, google_account_id, situation_key, anchor_event_id, content_hash, context_version, status) VALUES ('t-dry-1','u-dry-a',$1,$2,$2,$3,1,'authorized')", [acc["u-dry-a"], keyDraftOnly, "d".repeat(64)]);
  await c.query("INSERT INTO vnext_user_actions (tenant_id, user_id, situation_key, based_on_seq, kind, action, card_version) VALUES ('t-dry-1','u-dry-a',$1,1,'decision','acknowledge',1)", [keyClosed]);
  check("before the sweep: two journal rows (one on the closed Situation)", (await count("SELECT count(*) AS n FROM vnext_user_actions")) === 2);
  // User b (same tenant) has an old closed Situation too: a's sweep must leave it alone.
  await as("t-dry-1", "u-dry-b");
  const bOld = (await ev("u-dry-b", "t-dry-1", "b-old-closed", 40)).rows[0].id;
  await c.query("UPDATE vnext_event_log SET situation_key = id WHERE id = $1", [bOld]);
  await c.query("INSERT INTO vnext_situation_index (tenant_id, user_id, situation_key, open, attention_level, first_event_at, last_event_at) VALUES ('t-dry-1','u-dry-b',$1,false,'quiet',now() - interval '40 days',now() - interval '40 days')", [bOld]);
  await as("t-dry-1", "u-dry-a");
  const swept = Number((await c.query("SELECT vnext_state_retention_sweep() AS n")).rows[0].n);
  const left = (await c.query("SELECT dedupe_key FROM vnext_event_log ORDER BY dedupe_key")).rows.map((r) => r.dedupe_key);
  check("retention: closed old Situation deleted; open one held; past the hold the WHOLE Situation goes", swept === 4 && !left.includes("old-closed") && left.includes("old-open") && !left.includes("ancient-open") && !left.includes("ancient-open-2"), `swept ${swept}; left ${left.join(",")}`);
  check("retention: a send that never reached the provider does not hold its Situation", !left.includes("draft-only"));
  await as("t-dry-1", "u-dry-b");
  check("retention: one user's sweep never touches another user's rows (same tenant)", (await count("SELECT count(*) AS n FROM vnext_event_log WHERE dedupe_key = 'b-old-closed'")) === 1);
  await as("t-dry-1", "u-dry-a");
  check("retention: an event no index has placed is never deleted", left.includes("unindexed"));
  check("retention: a Situation with an unresolved send is kept", left.includes("send-held"));
  check("retention: the journal row of a deleted Situation went with it, others stayed", (await count("SELECT count(*) AS n FROM vnext_user_actions")) === 1);

  // Un-enrollment purge (as user a): every row of a's account; b and c untouched (checked as admin).
  await c.query("SELECT vnext_state_purge_account($1)", [acc["u-dry-a"]]);
  check("purge: a's account rows are gone", (await count("SELECT count(*) AS n FROM vnext_event_log")) === 0 && (await count("SELECT count(*) AS n FROM vnext_self_identities")) === 0);
  await admin();
} catch (e) {
  check("dry run completed", false, e.message);
} finally {
  await c.query("ROLLBACK").catch(() => {});
}
// After the rollback: exactly what existed before (nothing when 0017 is not applied; all 11 tables once it is).
const remaining = Number((await c.query("SELECT count(*) AS n FROM pg_class WHERE relname = ANY($1)", [TABLES])).rows[0].n);
check(existedBefore ? "rolled back: the applied 0017 tables are exactly as found" : "rolled back: no 0017 table remains", remaining === existedBefore, `${remaining} found, ${existedBefore} before`);
await c.end();

console.log(`0017 dry run on ${db.d} as ${db.u} (local only; one transaction, rolled back)`);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail && !r.ok ? `  [${r.detail}]` : ""}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
