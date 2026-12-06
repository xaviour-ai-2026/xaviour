/**
 * StateStore — the durable-state boundary for product data (Phase 2).
 * One interface, two backends:
 *   PgStateStore   — DEFAULT: tenant-scoped Postgres via withTenantTransaction,
 *                    FORCEd RLS underneath, redaction on audit/ledger writes.
 *   JsonStateStore — dev/comparison adapter over the legacy .xaviour-cache
 *                    files (single-user; selected with XAVIOUR_STATE=json).
 * Load/save-all semantics mirror the legacy file modules so domain logic
 * ports without behavioural change; PG saves upsert every row and delete
 * rows that disappeared, always inside ONE tenant transaction. The index
 * domain additionally offers saveDelta (changed rows only, 2026-09-06).
 * Exception: the audit domain is append-only (Phase C, 2026-09-22) — a save
 * never deletes or rewrites a row, so concurrent writers cannot erase each other.
 * Never accepts tenant/user ids from clients — identity comes in as the
 * Phase 1 AuthenticatedUser.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AuthenticatedUser } from "../identity";
import type { PoolClient } from "pg";
import { ensureIdentity, withTenantTransaction, type TenantTx } from "../db";
import { redactForPersistence } from "./redaction";
import type { LedgerEntry } from "../pipeline/ledger";
import type { AuditEntry } from "../pipeline/actions";
import type { LearnedRule } from "../pipeline/preferences";
import type { SenderProfile } from "../pipeline/senderProfiles";
import type { IndexedMessage } from "../pipeline/indexer";
import type { PendingDecision } from "../pipeline/pendingDecisions";
import type { ActionableFamily } from "../pipeline/actionables";
import type { TidySettings } from "../pipeline/tidySettings";

export interface IndexFile {
  version: number;
  complete: boolean;
  totalEstimate: number;
  /**
   * Inventory resume cursor (Phase C): the Gmail page token of the NEXT inventory page. Persisted in
   * sync_state.meta so a restart continues the historical walk instead of re-listing from the newest mail.
   * Undefined once the inventory is complete.
   */
  pageToken?: string;
  /** Incremental history anchor (sync_state.history_id) — a restart resumes from the last delta. */
  historyId?: string;
  items: Record<string, IndexedMessage>;
}
export interface SenderProfilesFile {
  historyId: string;
  builtAt: string;
  profiles: Record<string, SenderProfile>;
}

/** One durable domain: load everything for this user, save everything back. */
export interface DomainStore<T> {
  load(): Promise<T | null>;
  save(value: T): Promise<void>;
}

/**
 * Index write reduction (2026-09-06): a persist writes the rows that changed
 * since the last one — not all ~5,000. `upserts` are the changed rows,
 * `removals` the ids the index has forgotten (Gmail reported them deleted, or
 * a refetch found them gone); both apply in ONE tenant transaction.
 */
export interface IndexDelta {
  version: number;
  complete: boolean;
  totalEstimate: number;
  pageToken?: string;
  historyId?: string;
  upserts: IndexedMessage[];
  removals: string[];
}

/** The index domain: full save (JSON adapter, first load) plus the delta path adapters can implement. */
export interface IndexStore extends DomainStore<IndexFile> {
  saveDelta?(delta: IndexDelta): Promise<void>;
}

/** Audit store: `save` upserts every entry given; `saveDelta` upserts only the changed ones (Postgres). Never deletes. */
export interface AuditStore extends DomainStore<AuditEntry[]> {
  saveDelta?(entries: AuditEntry[]): Promise<void>;
}

export interface StateStore {
  ledger: DomainStore<LedgerEntry[]>;
  audit: AuditStore;
  rules: DomainStore<LearnedRule[]>;
  senderProfiles: DomainStore<SenderProfilesFile>;
  index: IndexStore;
  pending: DomainStore<PendingDecision[]>;
  actionables: DomainStore<Record<string, ActionableFamily>>;
  /** "Keep my inbox tidy" (account-scoped; PG keeps it in sync_state.meta like the profile anchors). */
  settings: DomainStore<TidySettings>;
}

/* ── Postgres backend ────────────────────────────────────────────────────── */

const iso = (v: unknown): string | null => {
  if (typeof v !== "string" || !v) return null;
  return Number.isNaN(Date.parse(v)) ? null : v;
};

const REF_COLS = 15;
const REF_CHUNK = 250; // 250 rows × 15 params = 3,750 placeholders per statement — well under PG's 65,535
/** The Gmail labels the decision engine reads (policy.ts); everything else (user labels, INBOX, UNREAD) is not persisted here. */
export const ENGINE_LABEL_RE = /^(CATEGORY_[A-Z]+|IMPORTANT|STARRED)$/;
/** Captured-but-empty is stored as this marker: '{}' means never captured (0020), never "no labels". */
const NO_ENGINE_LABELS = "NONE";
export const engineLabels = (labels: string[] | undefined): string[] => { const l = (labels ?? []).filter((x) => ENGINE_LABEL_RE.test(x)).sort(); return l.length ? l : [NO_ENGINE_LABELS]; };

/** Multi-row upsert of message refs: one statement per ≤250 rows instead of one per row (was 5,010 round trips per persist). */
async function upsertMessageRefs(client: PoolClient, tenantId: string, acc: string, rows: IndexedMessage[]): Promise<void> {
  for (let start = 0; start < rows.length; start += REF_CHUNK) {
    const chunk = rows.slice(start, start + REF_CHUNK);
    const values = chunk.map((_, k) => `(${Array.from({ length: REF_COLS }, (_, c) => `$${k * REF_COLS + c + 1}`).join(",")})`).join(",");
    const params: unknown[] = [];
    for (const m of chunk) {
      params.push(
        tenantId, acc, m.id, m.threadId, m.fromName ?? "", m.fromEmail ?? "",
        m.subject ?? "", iso(m.receivedAt), m.inInbox ?? false, m.unread ?? false,
        m.sentByMe ?? false, m.hasListUnsubscribe ?? false, m.isFromNoReply ?? false,
        (m as { category?: string }).category ?? null,
        // Labels never captured for this row (a pre-0020 load) stay '{}': the backfill fetches them, nothing is invented.
        (m as { labelsMissing?: boolean }).labelsMissing ? [] : engineLabels(m.labelIds),
      );
    }
    await client.query(
      `INSERT INTO message_refs (tenant_id, google_account_id, id, thread_id, from_name, from_email,
         subject, received_at, in_inbox, unread, sent_by_me, has_list_unsubscribe, is_from_no_reply, category, label_ids)
       VALUES ${values}
       ON CONFLICT (tenant_id, google_account_id, id) DO UPDATE SET
         thread_id=EXCLUDED.thread_id, from_name=EXCLUDED.from_name, from_email=EXCLUDED.from_email,
         subject=EXCLUDED.subject, received_at=EXCLUDED.received_at, in_inbox=EXCLUDED.in_inbox,
         unread=EXCLUDED.unread, sent_by_me=EXCLUDED.sent_by_me,
         has_list_unsubscribe=EXCLUDED.has_list_unsubscribe, is_from_no_reply=EXCLUDED.is_from_no_reply,
         category=EXCLUDED.category,
         label_ids=CASE WHEN EXCLUDED.label_ids = '{}' THEN message_refs.label_ids ELSE EXCLUDED.label_ids END, updated_at=now()`,
      params,
    );
  }
}

/** The one sync_state row every index persist refreshes (progress counters, cursors + schema version). */
async function upsertIndexSyncState(client: PoolClient, tenantId: string, acc: string, f: { complete: boolean; totalEstimate: number; version: number; pageToken?: string; historyId?: string }): Promise<void> {
  // The inventory cursor rides in meta next to the index version (jsonb merge keeps the other keys); a missing
  // cursor REMOVES the stored one (inventory complete, nothing to resume). history_id is an existing column
  // (0002) that only moves forward from here: a persist without an anchor keeps the stored one.
  await client.query(
    `INSERT INTO sync_state (tenant_id, google_account_id, index_complete, total_estimate, history_id, meta)
     VALUES ($1,$2,$3,$4,$6, jsonb_build_object('indexVersion', $5::int)
              || CASE WHEN $7::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('inventoryPageToken', $7::text) END)
     ON CONFLICT (tenant_id, google_account_id) DO UPDATE SET
       index_complete=EXCLUDED.index_complete, total_estimate=EXCLUDED.total_estimate,
       history_id=COALESCE($6, sync_state.history_id),
       meta = (sync_state.meta - 'inventoryPageToken') || jsonb_build_object('indexVersion', $5::int)
              || CASE WHEN $7::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('inventoryPageToken', $7::text) END,
       updated_at=now()`,
    [tenantId, acc, f.complete, f.totalEstimate, f.version, f.historyId ?? null, f.pageToken ?? null],
  );
}

class PgStateStore implements StateStore {
  private user: AuthenticatedUser;
  /** Vault account id for account-scoped domains (index/profiles/pending). */
  private accountId: string | null;

  constructor(user: AuthenticatedUser, accountId: string | null) {
    this.user = user;
    this.accountId = accountId;
  }

  private tx<T>(fn: (t: TenantTx) => Promise<T>): Promise<T> {
    return withTenantTransaction(this.user, fn);
  }

  private needAccount(): string {
    if (!this.accountId) throw new Error("No Google account bound — account-scoped state unavailable.");
    return this.accountId;
  }

  ledger: DomainStore<LedgerEntry[]> = {
    load: () =>
      this.tx(async ({ client }) => {
        const r = await client.query(
          `SELECT entry_id, message_id, thread_id, family, subject, proposed_action, signals, confidence,
                  rule_applied, recommended_at, user_response, rule_learned, executed, undone, ai
           FROM decisions ORDER BY recommended_at`,
        );
        if (r.rows.length === 0) return null;
        return r.rows.map((row) => ({
          entryId: row.entry_id,
          messageId: row.message_id,
          threadId: row.thread_id,
          family: row.family,
          subject: row.subject,
          proposedAction: row.proposed_action,
          signals: row.signals,
          confidence: row.confidence,
          ruleApplied: row.rule_applied ?? undefined,
          recommendedAt: row.recommended_at?.toISOString() ?? "",
          userResponse: row.user_response ?? undefined,
          ruleLearned: row.rule_learned ?? undefined,
          executed: row.executed ?? undefined,
          undone: row.undone ?? undefined,
          ai: row.ai ?? undefined,
        })) as LedgerEntry[];
      }),
    save: (entries) =>
      this.tx(async ({ client, tenantId, userId }) => {
        const safe = redactForPersistence(entries);
        const keep = safe.map((e) => e.entryId);
        await client.query(`DELETE FROM decisions WHERE NOT (entry_id = ANY($1))`, [keep]);
        for (const e of safe) {
          await client.query(
            `INSERT INTO decisions (tenant_id, user_id, google_account_id, entry_id, message_id, thread_id,
               family, subject, proposed_action, signals, confidence, rule_applied, recommended_at,
               user_response, rule_learned, executed, undone, ai)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
             ON CONFLICT (tenant_id, entry_id) DO UPDATE SET
               message_id=EXCLUDED.message_id, thread_id=EXCLUDED.thread_id, family=EXCLUDED.family,
               subject=EXCLUDED.subject, proposed_action=EXCLUDED.proposed_action, signals=EXCLUDED.signals,
               confidence=EXCLUDED.confidence, rule_applied=EXCLUDED.rule_applied,
               recommended_at=EXCLUDED.recommended_at, user_response=EXCLUDED.user_response,
               rule_learned=EXCLUDED.rule_learned, executed=EXCLUDED.executed, undone=EXCLUDED.undone,
               ai=EXCLUDED.ai, updated_at=now()`,
            [
              tenantId, userId, this.accountId, e.entryId, e.messageId, e.threadId ?? "",
              e.family ?? "", e.subject ?? "", e.proposedAction, JSON.stringify(e.signals ?? []),
              e.confidence ?? "", e.ruleApplied ?? null, iso(e.recommendedAt),
              e.userResponse ? JSON.stringify(e.userResponse) : null, e.ruleLearned ?? null,
              e.executed ? JSON.stringify(e.executed) : null, e.undone ? JSON.stringify(e.undone) : null,
              e.ai ? JSON.stringify(e.ai) : null,
            ],
          );
        }
      }),
  };

  audit: AuditStore = {
    load: () =>
      this.tx(async ({ client }) => {
        const r = await client.query(`SELECT * FROM action_audit ORDER BY at`);
        if (r.rows.length === 0) return null;
        return r.rows.map((row) => ({
          auditId: row.audit_id,
          at: row.at?.toISOString() ?? "",
          action: row.action,
          requestedBy: row.requested_by,
          userConfirmed: row.user_confirmed,
          requestedIds: row.requested_ids,
          executedIds: row.executed_ids,
          skippedIds: row.skipped,
          labelId: row.label_id ?? undefined,
          labelName: row.label_name ?? undefined,
          // The action-engine execution behind this entry — what Tidy undo reverses.
          executionId: row.execution_id ?? undefined,
          reversible: row.reversible,
          undoOfAuditId: row.undo_of_audit_id ?? undefined,
          undoneAt: row.undone_at?.toISOString() ?? undefined,
          note: row.note ?? undefined,
        })) as unknown as AuditEntry[];
      }),
    // Append-only and immutable (Phase C, 2026-09-22): a save upserts the entries it is given and NEVER
    // deletes or rewrites what is already there — the only field that may change after the fact is undone_at
    // (set once by an undo). The old full-replace save let a second writer delete the first one's entries,
    // which is how a live run lost 11 batches' history under two pump loops (Checkpoint A.1, 2026-09-07).
    save: (entries) => this.upsertAudit(entries),
    saveDelta: (entries) => this.upsertAudit(entries),
  };

  private upsertAudit(entries: AuditEntry[]): Promise<void> {
    return this.tx(async ({ client, tenantId, userId }) => {
      const safe = redactForPersistence(entries);
      for (const e of safe as AuditEntry[]) {
        await client.query(
          `INSERT INTO action_audit (tenant_id, user_id, google_account_id, audit_id, at, action,
             requested_by, user_confirmed, requested_ids, executed_ids, skipped, label_id, label_name,
             reversible, undo_of_audit_id, undone_at, note, execution_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
           ON CONFLICT (tenant_id, audit_id) DO UPDATE SET
             undone_at = COALESCE(action_audit.undone_at, EXCLUDED.undone_at)`,
          [
            tenantId, userId, this.accountId, e.auditId, iso(e.at), e.action,
            e.requestedBy, e.userConfirmed, JSON.stringify(e.requestedIds ?? []),
            JSON.stringify(e.executedIds ?? []), JSON.stringify(e.skippedIds ?? []),
            e.labelId ?? null, (e as { labelName?: string }).labelName ?? null,
            e.reversible, e.undoOfAuditId ?? null, iso(e.undoneAt ?? null), e.note ?? null,
            e.executionId ?? null,
          ],
        );
      }
    });
  }

  rules: DomainStore<LearnedRule[]> = {
    load: () =>
      this.tx(async ({ client }) => {
        const r = await client.query(`SELECT rule_id, target, verdict, reason, origin, source, created_at FROM learned_rules ORDER BY created_at`);
        if (r.rows.length === 0) return null;
        return r.rows.map((row) => ({
          ruleId: row.rule_id,
          target: row.target?.target ?? row.target,
          when: row.target?.when,
          verdict: row.verdict,
          reason: row.reason,
          origin: row.origin,
          source: row.source,
          createdAt: row.created_at?.toISOString() ?? "",
        })) as unknown as LearnedRule[];
      }),
    save: (rules) =>
      this.tx(async ({ client, tenantId, userId }) => {
        const safe = redactForPersistence(rules);
        const keep = safe.map((r) => r.ruleId);
        await client.query(`DELETE FROM learned_rules WHERE NOT (rule_id = ANY($1))`, [keep]);
        for (const r of safe as (LearnedRule & { when?: unknown })[]) {
          await client.query(
            `INSERT INTO learned_rules (tenant_id, user_id, rule_id, target, verdict, reason, origin, source, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT (tenant_id, rule_id) DO UPDATE SET
               target=EXCLUDED.target, verdict=EXCLUDED.verdict, reason=EXCLUDED.reason,
               origin=EXCLUDED.origin, source=EXCLUDED.source`,
            [
              tenantId, userId, r.ruleId,
              JSON.stringify({ target: r.target, when: r.when }),
              r.verdict, r.reason ?? "", r.origin ?? "", r.source ?? "", iso(r.createdAt),
            ],
          );
        }
      }),
  };

  senderProfiles: DomainStore<SenderProfilesFile> = {
    load: () =>
      this.tx(async ({ client }) => {
        const acc = this.needAccount();
        const meta = await client.query(`SELECT meta FROM sync_state WHERE google_account_id = $1`, [acc]);
        const rows = await client.query(`SELECT key, profile FROM sender_profiles WHERE google_account_id = $1`, [acc]);
        if (rows.rows.length === 0) return null;
        const profiles: Record<string, SenderProfile> = {};
        for (const r of rows.rows) profiles[r.key] = r.profile;
        const m = meta.rows[0]?.meta ?? {};
        return { historyId: m.profilesHistoryId ?? "", builtAt: m.profilesBuiltAt ?? "", profiles };
      }),
    save: (file) =>
      this.tx(async ({ client, tenantId }) => {
        const acc = this.needAccount();
        const keys = Object.keys(file.profiles);
        await client.query(`DELETE FROM sender_profiles WHERE google_account_id = $1 AND NOT (key = ANY($2))`, [acc, keys]);
        for (const [key, profile] of Object.entries(file.profiles)) {
          await client.query(
            `INSERT INTO sender_profiles (tenant_id, google_account_id, key, profile, built_at)
             VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (tenant_id, google_account_id, key) DO UPDATE SET profile=EXCLUDED.profile, built_at=EXCLUDED.built_at`,
            [tenantId, acc, key, JSON.stringify(profile), iso(file.builtAt)],
          );
        }
        await client.query(
          `INSERT INTO sync_state (tenant_id, google_account_id, meta)
           VALUES ($1,$2, jsonb_build_object('profilesHistoryId', $3::text, 'profilesBuiltAt', $4::text))
           ON CONFLICT (tenant_id, google_account_id) DO UPDATE SET
             meta = sync_state.meta || jsonb_build_object('profilesHistoryId', $3::text, 'profilesBuiltAt', $4::text),
             updated_at = now()`,
          [tenantId, acc, file.historyId, file.builtAt],
        );
      }),
  };

  index: IndexStore = {
    load: () =>
      this.tx(async ({ client }) => {
        const acc = this.needAccount();
        const meta = await client.query(
          `SELECT history_id, index_complete, total_estimate, meta FROM sync_state WHERE google_account_id = $1`,
          [acc],
        );
        const rows = await client.query(
          `SELECT id, thread_id, from_name, from_email, subject, received_at, in_inbox, unread, sent_by_me,
                  has_list_unsubscribe, is_from_no_reply, category, label_ids
           FROM message_refs WHERE google_account_id = $1`,
          [acc],
        );
        if (rows.rows.length === 0 && !meta.rows[0]) return null;
        const items: Record<string, IndexedMessage> = {};
        for (const r of rows.rows) {
          items[r.id] = {
            id: r.id,
            threadId: r.thread_id,
            fromName: r.from_name,
            fromEmail: r.from_email,
            subject: r.subject,
            receivedAt: r.received_at?.toISOString() ?? "",
            inInbox: r.in_inbox,
            unread: r.unread,
            sentByMe: r.sent_by_me,
            hasListUnsubscribe: r.has_list_unsubscribe,
            isFromNoReply: r.is_from_no_reply,
            category: r.category,
            labelIds: Array.isArray(r.label_ids) ? r.label_ids.filter((l: string) => l !== NO_ENGINE_LABELS) : [],
            // '{}' = captured before 0020: the indexer refetches these rows in bounded steps (labels are never guessed).
            ...(!Array.isArray(r.label_ids) || r.label_ids.length === 0 ? { labelsMissing: true } : {}),
          } as unknown as IndexedMessage;
        }
        const m = meta.rows[0];
        return {
          version: m?.meta?.indexVersion ?? 1,
          complete: m?.index_complete ?? false,
          totalEstimate: m?.total_estimate ?? rows.rows.length,
          pageToken: typeof m?.meta?.inventoryPageToken === "string" ? (m.meta.inventoryPageToken as string) : undefined,
          historyId: typeof m?.history_id === "string" && m.history_id ? (m.history_id as string) : undefined,
          items,
        };
      }),
    save: (file) =>
      this.tx(async ({ client, tenantId }) => {
        const acc = this.needAccount();
        const ids = Object.keys(file.items);
        await client.query(`DELETE FROM message_refs WHERE google_account_id = $1 AND NOT (id = ANY($2))`, [acc, ids]);
        await upsertMessageRefs(client, tenantId, acc, Object.values(file.items));
        await upsertIndexSyncState(client, tenantId, acc, file);
      }),
    // Delta persist: the changed rows in ≤250-row multi-row statements, the forgotten ids deleted by
    // explicit id list (account-scoped, tenant-scoped by RLS), plus the one sync_state row — one transaction.
    saveDelta: (delta) =>
      this.tx(async ({ client, tenantId }) => {
        const acc = this.needAccount();
        if (delta.removals.length > 0) await client.query(`DELETE FROM message_refs WHERE google_account_id = $1 AND id = ANY($2)`, [acc, delta.removals]);
        await upsertMessageRefs(client, tenantId, acc, delta.upserts);
        await upsertIndexSyncState(client, tenantId, acc, delta);
      }),
  };

  pending: DomainStore<PendingDecision[]> = {
    load: () =>
      this.tx(async ({ client }) => {
        // Lifecycle columns (migration 0009): the card id and resolved state survive a restart.
        const r = await client.query(`SELECT pending_id, message_id, thread_id, sender, from_email, subject, received_at, lane, decision, created_at, resolved_at, resolution FROM pending_decisions ORDER BY received_at`);
        if (r.rows.length === 0) return null;
        return r.rows.map((row) => ({
          pendingId: row.pending_id ?? `pend-${row.message_id}`,
          messageId: row.message_id,
          threadId: row.thread_id,
          sender: row.sender,
          fromEmail: row.from_email,
          subject: row.subject,
          receivedAt: row.received_at?.toISOString() ?? "",
          lane: row.lane,
          decision: row.decision,
          createdAt: row.created_at?.toISOString() ?? "",
          resolvedAt: row.resolved_at?.toISOString() ?? undefined,
          resolution: row.resolution ?? undefined,
        })) as unknown as PendingDecision[];
      }),
    save: (items) =>
      this.tx(async ({ client, tenantId, userId }) => {
        const safe = redactForPersistence(items);
        const keep = safe.map((p) => p.messageId);
        await client.query(`DELETE FROM pending_decisions WHERE NOT (message_id = ANY($1))`, [keep]);
        for (const p of safe as PendingDecision[]) {
          await client.query(
            `INSERT INTO pending_decisions (tenant_id, user_id, google_account_id, message_id, thread_id,
               sender, from_email, subject, received_at, lane, decision, pending_id, created_at, resolved_at, resolution)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,COALESCE($13::timestamptz, now()),$14,$15)
             ON CONFLICT (tenant_id, message_id) DO UPDATE SET
               lane=EXCLUDED.lane, decision=EXCLUDED.decision, subject=EXCLUDED.subject,
               pending_id=EXCLUDED.pending_id, resolved_at=EXCLUDED.resolved_at, resolution=EXCLUDED.resolution`,
            [
              tenantId, userId, this.accountId, p.messageId, p.threadId ?? "",
              p.sender ?? "", p.fromEmail ?? "", p.subject ?? "", iso(p.receivedAt),
              p.lane, JSON.stringify(p.decision),
              p.pendingId ?? `pend-${p.messageId}`, iso(p.createdAt), iso(p.resolvedAt ?? null), p.resolution ?? null,
            ],
          );
        }
      }),
  };

  settings: DomainStore<TidySettings> = {
    load: () =>
      this.tx(async ({ client }) => {
        const acc = this.needAccount();
        const r = await client.query(`SELECT meta FROM sync_state WHERE google_account_id = $1`, [acc]);
        const m = r.rows[0]?.meta ?? {};
        if (typeof m.continuousTidy !== "boolean") return null;
        return { continuousTidy: m.continuousTidy, continuousTidyAt: typeof m.continuousTidyAt === "string" ? m.continuousTidyAt : undefined };
      }),
    save: (v) =>
      this.tx(async ({ client, tenantId }) => {
        const acc = this.needAccount();
        await client.query(
          `INSERT INTO sync_state (tenant_id, google_account_id, meta)
           VALUES ($1,$2, jsonb_build_object('continuousTidy', $3::boolean, 'continuousTidyAt', $4::text))
           ON CONFLICT (tenant_id, google_account_id) DO UPDATE SET
             meta = sync_state.meta || jsonb_build_object('continuousTidy', $3::boolean, 'continuousTidyAt', $4::text), updated_at = now()`,
          [tenantId, acc, v.continuousTidy, v.continuousTidyAt ?? null],
        );
      }),
  };

  actionables: DomainStore<Record<string, ActionableFamily>> = {
    load: () =>
      this.tx(async ({ client }) => {
        const r = await client.query(`SELECT family_key, state, changed_at, history, snoozed_until FROM actionable_states`);
        if (r.rows.length === 0) return null;
        const out: Record<string, ActionableFamily> = {};
        for (const row of r.rows) {
          out[row.family_key] = {
            familyKey: row.family_key,
            state: row.state,
            changedAt: row.changed_at?.toISOString() ?? "",
            history: row.history,
            snoozedUntil: row.snoozed_until?.toISOString() ?? undefined,
          } as unknown as ActionableFamily;
        }
        return out;
      }),
    save: (map) =>
      this.tx(async ({ client, tenantId, userId }) => {
        const keys = Object.keys(map);
        await client.query(`DELETE FROM actionable_states WHERE NOT (family_key = ANY($1))`, [keys]);
        for (const [key, f] of Object.entries(map)) {
          await client.query(
            `INSERT INTO actionable_states (tenant_id, user_id, family_key, state, changed_at, history, snoozed_until)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (tenant_id, family_key) DO UPDATE SET
               state=EXCLUDED.state, changed_at=EXCLUDED.changed_at, history=EXCLUDED.history,
               snoozed_until=EXCLUDED.snoozed_until`,
            [
              tenantId, userId, key, f.state, iso(f.changedAt),
              JSON.stringify(f.history ?? []), iso((f as { snoozedUntil?: string }).snoozedUntil ?? null),
            ],
          );
        }
      }),
  };
}

/* ── Legacy JSON backend (dev/comparison; single-user .xaviour-cache) ─────── */

const CACHE_DIR = path.join(process.cwd(), ".xaviour-cache");

function jsonDomain<T>(file: string): DomainStore<T> {
  const p = path.join(CACHE_DIR, file);
  return {
    async load() {
      try {
        return JSON.parse(readFileSync(p, "utf8")) as T;
      } catch {
        return null;
      }
    },
    async save(value: T) {
      mkdirSync(CACHE_DIR, { recursive: true });
      writeFileSync(p, JSON.stringify(value, null, 2));
    },
  };
}

class JsonStateStore implements StateStore {
  ledger = jsonDomain<LedgerEntry[]>("decision-ledger.json");
  audit = jsonDomain<AuditEntry[]>("action-audit.json");
  rules = jsonDomain<LearnedRule[]>("preferences.json");
  senderProfiles = jsonDomain<SenderProfilesFile>("sender-profiles.json");
  index = jsonDomain<IndexFile>("index.json");
  pending = jsonDomain<PendingDecision[]>("pending-decisions.json");
  actionables = jsonDomain<Record<string, ActionableFamily>>("actionable-states.json");
  settings = jsonDomain<TidySettings>("tidy-settings.json");
}

/* ── selection ────────────────────────────────────────────────────────────── */

const identityReady = new Set<string>();

/**
 * Store for this user (+ optionally the bound Google account). Postgres by
 * default; XAVIOUR_STATE=json opts into the legacy single-user file adapter
 * (mock/dev comparison only — never a production target).
 */
export async function getStateStore(user: AuthenticatedUser, accountId: string | null): Promise<StateStore> {
  if (process.env.XAVIOUR_STATE === "json") return new JsonStateStore();
  const key = `${user.tenantId}|${user.userId}`;
  if (!identityReady.has(key)) {
    await ensureIdentity(user); // FK targets exist before first product write
    identityReady.add(key);
  }
  return new PgStateStore(user, accountId);
}
