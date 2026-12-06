/**
 * DEV-ONLY importer: .xaviour-cache JSON → local Postgres durable state.
 * Migrates ONLY durable-minimal fields into the tenant-scoped Phase 2 tables,
 * bound to an explicitly selected dev tenant/user/google-account. Source
 * files are opened read-only and never modified. Idempotent (upserts on the
 * same natural keys). Refuses any database that is not xaviour_local.
 * Reports counts/categories only — never raw records or email content.
 *
 * Usage:
 *   node scripts/import-cache-local.mjs --tenant dev-tenant-1 --user dev-user-a --account <uuid> [--dry-run]
 * The account uuid comes from /api/auth/google/scopes (accountId) or
 * `SELECT id, email FROM google_accounts` — required for account-scoped state.
 *
 * Runs as the ADMIN/local connection but SETS the tenant context anyway so
 * FORCEd RLS constraints stay observable; superuser bypass is acceptable for
 * a dev import tool that can never point at a remote DB.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";

const args = process.argv.slice(2);
const opt = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const DRY = args.includes("--dry-run");
const TENANT = opt("tenant", "dev-tenant-1");
const USER = opt("user", "dev-user-a");
const ACCOUNT = opt("account");

const url = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const dbname = new URL(url).pathname.replace(/^\//, "");
if (dbname !== "xaviour_local") {
  console.error(`REFUSED: importer only ever targets xaviour_local (got "${dbname}").`);
  process.exit(1);
}

const CACHE = path.join(process.cwd(), ".xaviour-cache");
const readJson = (f) => {
  try {
    return JSON.parse(readFileSync(path.join(CACHE, f), "utf8"));
  } catch {
    return null;
  }
};

// Durable-classification note (Phase 2): none of these files carry raw email
// bodies — index/ledger/profiles/pending are header-level metadata. Fields
// that are NOT durable-minimal (none present today) would be skipped here.
const counts = { skippedRawContentFields: 0 };
const iso = (v) => (v && !Number.isNaN(Date.parse(v)) ? v : null);

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)", [TENANT, USER]);
  await client.query("INSERT INTO tenants (id) VALUES ($1) ON CONFLICT DO NOTHING", [TENANT]);
  await client.query("INSERT INTO users (tenant_id, id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [TENANT, USER]);

  if (ACCOUNT) {
    const acc = await client.query("SELECT id FROM google_accounts WHERE id = $1 AND tenant_id = $2 AND user_id = $3", [ACCOUNT, TENANT, USER]);
    if (acc.rows.length === 0) {
      console.error("REFUSED: --account does not belong to the selected tenant/user.");
      process.exit(1);
    }
  }

  // decisions (ledger)
  const ledger = readJson("decision-ledger.json") ?? [];
  for (const e of ledger) {
    await client.query(
      `INSERT INTO decisions (tenant_id, user_id, google_account_id, entry_id, message_id, thread_id, family,
         subject, proposed_action, signals, confidence, rule_applied, recommended_at, user_response,
         rule_learned, executed, undone, ai)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (tenant_id, entry_id) DO UPDATE SET user_response=EXCLUDED.user_response,
         executed=EXCLUDED.executed, undone=EXCLUDED.undone, ai=EXCLUDED.ai`,
      [TENANT, USER, ACCOUNT, e.entryId, e.messageId, e.threadId ?? "", e.family ?? "", e.subject ?? "",
       e.proposedAction, JSON.stringify(e.signals ?? []), e.confidence ?? "", e.ruleApplied ?? null,
       iso(e.recommendedAt), e.userResponse ? JSON.stringify(e.userResponse) : null, e.ruleLearned ?? null,
       e.executed ? JSON.stringify(e.executed) : null, e.undone ? JSON.stringify(e.undone) : null,
       e.ai ? JSON.stringify(e.ai) : null],
    );
  }
  counts.decisions = ledger.length;

  // action audit
  const audit = readJson("action-audit.json") ?? [];
  for (const a of audit) {
    await client.query(
      `INSERT INTO action_audit (tenant_id, user_id, google_account_id, audit_id, at, action, requested_by,
         user_confirmed, requested_ids, executed_ids, skipped, label_id, label_name, reversible,
         undo_of_audit_id, undone_at, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       ON CONFLICT (tenant_id, audit_id) DO NOTHING`,
      [TENANT, USER, ACCOUNT, a.auditId, iso(a.at), a.action, a.requestedBy ?? "user", a.userConfirmed ?? false,
       JSON.stringify(a.requestedIds ?? []), JSON.stringify(a.executedIds ?? []), JSON.stringify(a.skippedIds ?? []),
       a.labelId ?? null, a.labelName ?? null, a.reversible ?? true, a.undoOfAuditId ?? null,
       iso(a.undoneAt), a.note ?? null],
    );
  }
  counts.auditEntries = audit.length;

  // learned rules
  const rules = readJson("preferences.json") ?? [];
  for (const r of rules) {
    await client.query(
      `INSERT INTO learned_rules (tenant_id, user_id, rule_id, target, verdict, reason, origin, source, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id, rule_id) DO NOTHING`,
      [TENANT, USER, r.ruleId, JSON.stringify({ target: r.target, when: r.when }), r.verdict,
       r.reason ?? "", r.origin ?? "", r.source ?? "", iso(r.createdAt)],
    );
  }
  counts.rules = rules.length;

  // actionable states
  const actionables = readJson("actionable-states.json") ?? {};
  for (const [key, f] of Object.entries(actionables)) {
    await client.query(
      `INSERT INTO actionable_states (tenant_id, user_id, family_key, state, changed_at, history, snoozed_until)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_id, family_key) DO NOTHING`,
      [TENANT, USER, key, f.state, iso(f.changedAt), JSON.stringify(f.history ?? []), iso(f.snoozedUntil)],
    );
  }
  counts.actionableFamilies = Object.keys(actionables).length;

  // account-scoped domains
  if (ACCOUNT) {
    const index = readJson("index.json");
    const items = index?.items ?? {};
    for (const m of Object.values(items)) {
      await client.query(
        `INSERT INTO message_refs (tenant_id, google_account_id, id, thread_id, from_name, from_email, subject,
           received_at, in_inbox, unread, sent_by_me, has_list_unsubscribe, is_from_no_reply, category)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (tenant_id, google_account_id, id) DO UPDATE SET
           in_inbox=EXCLUDED.in_inbox, unread=EXCLUDED.unread, category=EXCLUDED.category`,
        [TENANT, ACCOUNT, m.id, m.threadId, m.fromName ?? "", m.fromEmail ?? "", m.subject ?? "",
         iso(m.receivedAt), m.inInbox ?? false, m.unread ?? false, m.sentByMe ?? false,
         m.hasListUnsubscribe ?? false, m.isFromNoReply ?? false, m.category ?? null],
      );
    }
    counts.messageRefs = Object.keys(items).length;

    const profiles = readJson("sender-profiles.json");
    for (const [key, profile] of Object.entries(profiles?.profiles ?? {})) {
      await client.query(
        `INSERT INTO sender_profiles (tenant_id, google_account_id, key, profile, built_at)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (tenant_id, google_account_id, key) DO UPDATE SET profile=EXCLUDED.profile`,
        [TENANT, ACCOUNT, key, JSON.stringify(profile), iso(profiles?.builtAt)],
      );
    }
    counts.senderProfiles = Object.keys(profiles?.profiles ?? {}).length;

    await client.query(
      `INSERT INTO sync_state (tenant_id, google_account_id, index_complete, total_estimate, meta)
       VALUES ($1,$2,$3,$4, jsonb_build_object('indexVersion', $5::int, 'profilesHistoryId', $6::text, 'profilesBuiltAt', $7::text))
       ON CONFLICT (tenant_id, google_account_id) DO UPDATE SET
         index_complete=EXCLUDED.index_complete, total_estimate=EXCLUDED.total_estimate,
         meta = sync_state.meta || EXCLUDED.meta, updated_at=now()`,
      [TENANT, ACCOUNT, index?.complete ?? false, index?.totalEstimate ?? 0, index?.version ?? 1,
       profiles?.historyId ?? "", profiles?.builtAt ?? ""],
    );

    const pending = readJson("pending-decisions.json") ?? [];
    for (const p of pending) {
      await client.query(
        `INSERT INTO pending_decisions (tenant_id, user_id, google_account_id, message_id, thread_id, sender,
           from_email, subject, received_at, lane, decision)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (tenant_id, message_id) DO NOTHING`,
        [TENANT, USER, ACCOUNT, p.messageId, p.threadId ?? "", p.sender ?? "", p.fromEmail ?? "",
         p.subject ?? "", iso(p.receivedAt), p.lane, JSON.stringify(p.decision)],
      );
    }
    counts.pendingDecisions = pending.length;
  } else {
    counts.note = "no --account: index / sender profiles / pending decisions skipped";
  }

  if (DRY) {
    await client.query("ROLLBACK");
    console.log("DRY RUN — nothing committed. Would import:");
  } else {
    await client.query("COMMIT");
    console.log("Imported:");
  }
  for (const [k, v] of Object.entries(counts)) console.log(`  ${k}: ${v}`);
} catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  console.error("import failed:", err.message);
  process.exit(1);
} finally {
  await client.end();
}
