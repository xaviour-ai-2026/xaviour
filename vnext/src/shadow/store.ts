/**
 * Durable state for the shadow (Phase 3A), event-sourced on purpose.
 * What is stored: normalized events (no body), derived items (the model readings, so a restart never
 * re-asks a model), body evidence claims (Phase 3A-C: closed codes, dates and event-to-event relations, kind "evidence"), deletions, the source cursor and lease, content-free turns, model usage, the request
 * log and observations. What is NOT stored as truth: Situations and links. They are rebuilt on load by
 * replaying the stored events through the slice's deterministic correlator with the stored items in
 * place; the rows in vnext_situations are a projection written after each pull for the report.
 * This keeps the in-memory slice unchanged and makes "restart and continue" a replay, not a migration.
 */
import type { Cursor } from "../connectors/gmailAdapter.ts";
import type { RequestLogEntry } from "../connectors/gmailTransport.ts";
import { automatedOptions } from "../capabilities.ts";
import { classifyAutomated } from "../consequence.ts";
import { processPending } from "../orchestrator.ts";
import { prepare } from "./intake.ts";
import type { Sys } from "../system.ts";
import { validEvidence, type EvidenceItem } from "../evidence.ts";
import type { DerivedItem, IncomingEvent, Situation, TurnRecord, XEvent } from "../types.ts";

export interface StoredEvent { id: string; event: IncomingEvent; category: string; dedupeKey: string; deletedAt: string | null }
/** Replay re-creates event ids by ingestion order. If a stored id does not come back, every stored reading would attach to the wrong event: stop. */
export function assertSameId(stored: string, replayed: string): void {
  if (stored !== replayed) throw new Error(`replay order drift: stored event ${stored} was re-created as ${replayed}`);
}
export interface StoredItems { eventId: string; revision: string; outcome: "ok" | "cannot_decide"; items: DerivedItem[] }
export interface CursorRow extends Cursor { verifiedAt: string | null; verifiedUntil: string | null; lastError: string | null; reauthRequired: boolean }
export interface ModelUsageRow { modelClass: string; modelId: string; purpose: string; inputTokens: number; outputTokens: number; costUsd: number; latencyMs: number; outcome: string }

const asDate = (s: string | null | undefined) => (s ? new Date(s) : null);

/** What the runner needs from storage. ShadowStore is the Postgres one; MemoryShadowStore (memoryStore.ts) is for fixtures and tests. */
export interface ShadowPersistence {
  loadCursor(): Promise<CursorRow>; saveCursor(row: CursorRow): Promise<void>;
  loadEvents(): Promise<StoredEvent[]>; saveEvent(e: XEvent, category: string): Promise<void>;
  markProcessed(eventIds: string[]): Promise<void>; markDeleted(objectIds: string[]): Promise<string[]>;
  saveItems(eventId: string, revision: string, outcome: "ok" | "cannot_decide", items: DerivedItem[]): Promise<void>; loadItems(): Promise<StoredItems[]>;
  /** Body evidence (Phase 3A-C). Kept apart from readings: it never becomes an ask, a fact or a commitment. */
  saveEvidence(items: EvidenceItem[]): Promise<void>; loadEvidence(): Promise<EvidenceItem[]>;
  saveSituations(rows: Situation[]): Promise<void>; saveTurns(turns: TurnRecord[]): Promise<void>;
  saveRequestLog(entries: RequestLogEntry[]): Promise<void>; saveModelUsage(rows: ModelUsageRow[]): Promise<void>;
  spentTodayUsd(): Promise<number>; saveObservation(situationId: string | null, data: unknown): Promise<void>; retentionSweep(): Promise<number>;
  /** Item rows the last load skipped because their content names another event (never trusted, reported). */
  skippedItems?: number;
}

/**
 * The one thing the store needs from a database connection. A pg PoolClient fits; so does the application's tenant
 * transaction client (apps/web withTenantTransaction), which is how the authenticated web binding reads this store.
 */
export interface Queryable { query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }> }

export class ShadowStore implements ShadowPersistence {
  private readonly c: Queryable;
  private readonly tenantId: string;
  private readonly accountId: string;
  constructor(client: Queryable, tenantId: string, accountId: string) { this.c = client; this.tenantId = tenantId; this.accountId = accountId; }

  // ── cursor and lease ──────────────────────────────────────────────────────────────────────────
  async loadCursor(): Promise<CursorRow> {
    const r = await this.c.query("SELECT history_id, backfill_page_token, backfill_complete, verified_at, verified_until, last_error, reauth_required FROM vnext_source_cursors WHERE tenant_id=$1 AND google_account_id=$2", [this.tenantId, this.accountId]);
    const x = r.rows[0];
    if (!x) return { historyId: null, backfillPageToken: null, backfillComplete: false, verifiedAt: null, verifiedUntil: null, lastError: null, reauthRequired: false };
    return { historyId: x.history_id, backfillPageToken: x.backfill_page_token, backfillComplete: x.backfill_complete, verifiedAt: x.verified_at?.toISOString() ?? null, verifiedUntil: x.verified_until?.toISOString() ?? null, lastError: x.last_error, reauthRequired: x.reauth_required };
  }
  async saveCursor(row: CursorRow): Promise<void> {
    await this.c.query(`INSERT INTO vnext_source_cursors (tenant_id, google_account_id, history_id, backfill_page_token, backfill_complete, verified_at, verified_until, last_error, reauth_required, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
      ON CONFLICT (tenant_id, google_account_id) DO UPDATE SET history_id=EXCLUDED.history_id, backfill_page_token=EXCLUDED.backfill_page_token, backfill_complete=EXCLUDED.backfill_complete,
        verified_at=EXCLUDED.verified_at, verified_until=EXCLUDED.verified_until, last_error=EXCLUDED.last_error, reauth_required=EXCLUDED.reauth_required, updated_at=now()`,
      [this.tenantId, this.accountId, row.historyId, row.backfillPageToken, row.backfillComplete, asDate(row.verifiedAt), asDate(row.verifiedUntil), row.lastError, row.reauthRequired]);
  }

  // ── events and items (the source of truth) ────────────────────────────────────────────────────
  async loadEvents(): Promise<StoredEvent[]> {
    const r = await this.c.query("SELECT id, dedupe_key, source, type, object_id, container_id, revision, occurred_at, observed_at, author, participants, title, reply_to, tokens, attachment_names, category, deleted_at FROM vnext_events WHERE tenant_id=$1 AND google_account_id=$2 ORDER BY (substring(id from '[0-9]+$'))::int, id", [this.tenantId, this.accountId]);
    return r.rows.map((x: Record<string, any>) => ({
      id: x.id, dedupeKey: x.dedupe_key, category: x.category, deletedAt: x.deleted_at?.toISOString() ?? null,
      event: {
        tenantId: this.tenantId, userId: "", source: x.source, type: x.type,
        providerRef: { connector: x.source, accountId: this.accountId, objectId: x.object_id, containerId: x.container_id, revision: x.revision },
        occurredAt: x.occurred_at.toISOString(),
        meta: { author: x.author, participants: x.participants, title: x.title, replyTo: x.reply_to ?? undefined, tokens: x.tokens, links: [], attachmentNames: x.attachment_names },
      },
    }));
  }
  async saveEvent(e: XEvent, category: string): Promise<void> {
    await this.c.query(`INSERT INTO vnext_events (tenant_id, google_account_id, id, dedupe_key, source, type, object_id, container_id, revision, occurred_at, observed_at, author, participants, title, reply_to, tokens, attachment_names, category)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`,
      [this.tenantId, this.accountId, e.id, e.dedupeKey, e.source, e.type, e.providerRef.objectId, e.providerRef.containerId, e.providerRef.revision, new Date(e.occurredAt), new Date(e.observedAt), e.meta.author, e.meta.participants, e.meta.title, e.meta.replyTo ?? null, e.meta.tokens, e.meta.attachmentNames, category]);
  }
  async markProcessed(eventIds: string[]): Promise<void> {
    if (eventIds.length) await this.c.query("UPDATE vnext_events SET processed_at=now() WHERE tenant_id=$1 AND id = ANY($2) AND processed_at IS NULL", [this.tenantId, eventIds]);
  }
  async markDeleted(objectIds: string[]): Promise<string[]> {
    if (!objectIds.length) return [];
    const r = await this.c.query("UPDATE vnext_events SET deleted_at=now() WHERE tenant_id=$1 AND google_account_id=$2 AND object_id = ANY($3) AND deleted_at IS NULL RETURNING id", [this.tenantId, this.accountId, objectIds]);
    return r.rows.map((x: { id: string }) => x.id);
  }
  /** Items by event. Replaces the event's items wholesale: a reading is one unit, refused or stored whole. */
  async saveItems(eventId: string, revision: string, outcome: "ok" | "cannot_decide", items: DerivedItem[]): Promise<void> {
    // A refused or empty reading still leaves a marker row (kind=_outcome), so a restart knows the event was looked at.
    // There is no DELETE grant: items are upserted by id and the marker by event.
    for (const i of items) {
      if (i.eventId !== eventId) throw new Error("derived item refused: it belongs to another event");
      // The upsert may only replace a row of the SAME event. An id already used by another event is refused loudly.
      const r = await this.c.query("INSERT INTO vnext_items (tenant_id, id, event_id, kind, derived_by, data) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id, id) DO UPDATE SET data=EXCLUDED.data WHERE vnext_items.event_id = EXCLUDED.event_id",
        [this.tenantId, i.id, eventId, i.kind, i.derivedBy, JSON.stringify({ ...i, revision })]);
      if (r.rowCount !== 1) throw new Error("derived item refused: its id is already used by another event");
    }
    await this.c.query("INSERT INTO vnext_items (tenant_id, id, event_id, kind, derived_by, data) VALUES ($1,$2,$3,'_outcome','shadow',$4) ON CONFLICT (tenant_id, id) DO UPDATE SET data=EXCLUDED.data",
      [this.tenantId, `outcome:${eventId}`, eventId, JSON.stringify({ outcome, revision, count: items.length })]);
  }
  /** Rows skipped by the last loadItems because their content names another event (corrupted by an id collision). */
  skippedItems = 0;
  async loadItems(): Promise<StoredItems[]> {
    this.skippedItems = 0;
    const r = await this.c.query("SELECT i.event_id, i.kind, i.data FROM vnext_items i JOIN vnext_events e ON e.tenant_id=i.tenant_id AND e.id=i.event_id WHERE i.tenant_id=$1 AND e.google_account_id=$2 AND i.kind <> 'evidence'", [this.tenantId, this.accountId]);
    const byEvent = new Map<string, StoredItems>();
    for (const x of r.rows as { event_id: string; kind: string; data: Record<string, any> }[]) {
      const cur = byEvent.get(x.event_id) ?? { eventId: x.event_id, revision: "", outcome: "ok", items: [] };
      if (x.kind === "_outcome") { cur.outcome = x.data.outcome; cur.revision = x.data.revision; }
      else if (x.data.eventId !== x.event_id) { this.skippedItems++; continue; } // never trusted: it is another event's content
      else { const { revision, ...item } = x.data; cur.items.push(item as unknown as DerivedItem); if (revision) cur.revision = revision; }
      byEvent.set(x.event_id, cur);
    }
    return [...byEvent.values()];
  }

  async saveEvidence(items: EvidenceItem[]): Promise<void> {
    for (const i of items) {
      if (!validEvidence(i) || !i.id.startsWith(`evidence:${i.eventId}:`)) throw new Error("evidence claim refused: not in the closed vocabulary");
      const r = await this.c.query("INSERT INTO vnext_items (tenant_id, id, event_id, kind, derived_by, data) VALUES ($1,$2,$3,'evidence',$4,$5) ON CONFLICT (tenant_id, id) DO UPDATE SET data=EXCLUDED.data WHERE vnext_items.event_id = EXCLUDED.event_id",
        [this.tenantId, i.id, i.eventId, i.derivedBy, JSON.stringify(i)]);
      if (r.rowCount !== 1) throw new Error("evidence claim refused: its id is already used by another event");
    }
  }
  /**
   * Stored claims that pass the shape check, belong to the row's own event, and come from that event's NEWEST read
   * (the read marker's stamp): a claim an older read produced and a newer read did not is not loaded again.
   */
  async loadEvidence(): Promise<EvidenceItem[]> {
    const rows = (await this.loadEvidenceRows()).filter((x) => validEvidence(x.data) && (x.data as EvidenceItem).eventId === x.event_id).map((x) => x.data as EvidenceItem);
    const stamp = new Map(rows.filter((c) => c.predicate === "read").map((c) => [c.eventId, c.readAt]));
    return rows.filter((c) => stamp.get(c.eventId) === c.readAt);
  }
  /** Every evidence row as stored, unchecked. For the one-off scrub of the first version's reference hashes only. */
  async loadEvidenceRows(): Promise<{ event_id: string; data: unknown }[]> {
    const r = await this.c.query("SELECT i.event_id, i.data FROM vnext_items i JOIN vnext_events e ON e.tenant_id=i.tenant_id AND e.id=i.event_id WHERE i.tenant_id=$1 AND e.google_account_id=$2 AND i.kind = 'evidence'", [this.tenantId, this.accountId]);
    return r.rows as { event_id: string; data: unknown }[];
  }

  // ── projections and operational records ───────────────────────────────────────────────────────
  async saveSituations(rows: Situation[]): Promise<void> {
    for (const s of rows) {
      await this.c.query(`INSERT INTO vnext_situations (tenant_id, google_account_id, id, state, state_cause, kind, understanding, data, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
        ON CONFLICT (tenant_id, id) DO UPDATE SET state=EXCLUDED.state, state_cause=EXCLUDED.state_cause, kind=EXCLUDED.kind, understanding=EXCLUDED.understanding, data=EXCLUDED.data, updated_at=now()`,
        [this.tenantId, this.accountId, s.id, s.state, s.stateCause, s.kind, s.understanding, JSON.stringify(s)]);
    }
  }
  async saveTurns(turns: TurnRecord[]): Promise<void> {
    for (const t of turns) await this.c.query("INSERT INTO vnext_turns (tenant_id, id, situation_id, trigger, at, data) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING", [this.tenantId, `${t.id}:${t.at}`, t.situationId, t.trigger, new Date(t.at), JSON.stringify(t)]);
  }
  async saveRequestLog(entries: RequestLogEntry[]): Promise<void> {
    for (const e of entries) await this.c.query("INSERT INTO vnext_request_log (tenant_id, google_account_id, at, method, path, status, latency_ms, quota_units, attempt) VALUES ($1,$2,$3,'GET',$4,$5,$6,$7,$8)", [this.tenantId, this.accountId, new Date(e.at), e.path, e.status, e.latencyMs, e.quotaUnits, e.attempt]);
  }
  async saveModelUsage(rows: ModelUsageRow[]): Promise<void> {
    for (const r of rows) await this.c.query("INSERT INTO vnext_model_usage (tenant_id, model_class, model_id, purpose, input_tokens, output_tokens, cost_usd, latency_ms, outcome) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [this.tenantId, r.modelClass, r.modelId, r.purpose, r.inputTokens, r.outputTokens, r.costUsd, r.latencyMs, r.outcome]);
  }
  /** USD spent by this tenant since local midnight: the input to the hard daily cap. */
  async spentTodayUsd(): Promise<number> {
    const r = await this.c.query("SELECT coalesce(sum(cost_usd),0)::float AS usd FROM vnext_model_usage WHERE tenant_id=$1 AND at >= date_trunc('day', now())", [this.tenantId]);
    return Number(r.rows[0]?.usd ?? 0);
  }
  async saveObservation(situationId: string | null, data: unknown): Promise<void> {
    await this.c.query("INSERT INTO vnext_shadow_observations (tenant_id, google_account_id, situation_id, data) VALUES ($1,$2,$3,$4)", [this.tenantId, this.accountId, situationId, JSON.stringify(data)]);
  }
  async retentionSweep(): Promise<number> {
    const r = await this.c.query("SELECT vnext_retention_sweep($1) AS n", [this.accountId]);
    return Number(r.rows[0]?.n ?? 0);
  }
}

/**
 * Rebuild the in-memory slice from stored events and items: ingest in original order (same ids, since the
 * Ids counter starts fresh and the order is the stored one), put each event's stored reading in place, then
 * let the correlator and orchestrator replay. Deleted events are forgotten afterwards. No model is called.
 * `quietVerdicts: false` (the web binding): an uncertain machine subject whose stored reading is empty stays unjudged,
 * so it is shown as not understood, never quiet. An empty reading cannot prove a "low value" verdict: rows written
 * before subjects were adjudicated (the 3A baseline pull) look exactly the same. A stored notice is still restored.
 */
export function replay(sys: Sys, userId: string, events: StoredEvent[], items: StoredItems[], evidence: EvidenceItem[] = [], opts: { quietVerdicts?: boolean } = {}): { ingested: number; forgotten: number } {
  const quietVerdicts = opts.quietVerdicts ?? true;
  const readings = new Map(items.map((i) => [i.eventId, i]));
  let ingested = 0;
  const deleted: string[] = [];
  for (const s of events) {
    const incoming = { ...s.event, userId, meta: { ...s.event.meta } }; // a copy: the stored row is not written to
    const sender = prepare(sys, incoming, s.category);
    const r = sys.log.ingest(incoming);
    if (r.status !== "accepted") continue;
    assertSameId(s.id, r.event.id);
    ingested++;
    const stored = readings.get(r.event.id);
    if (sender === "automated") {
      // Machines are re-judged from headers on every replay (deterministic, free). Only a model's verdict on an
      // uncertain subject is restored, so it is never asked twice.
      if (stored && stored.outcome === "ok" && classifyAutomated(r.event.meta.title, automatedOptions(r.event)).cls === "AUTOMATED_UNCERTAIN") {
        if (stored.items.some((i) => i.kind === "notice")) sys.adjudications.set(r.event.id, "consequential");
        else if (quietVerdicts) sys.adjudications.set(r.event.id, "low_value");
      }
    } else if (stored) sys.items.set(r.event.id, stored.revision || r.event.providerRef.revision, stored.items, stored.outcome);
    if (s.deletedAt) deleted.push(r.event.id);
  }
  // Body evidence goes back in place by event id (ids line up: checked above). Attention reads it on demand.
  const known = new Set(sys.log.events.map((e) => e.id));
  for (const c of evidence) if (known.has(c.eventId)) sys.evidence.set(c.eventId, [...(sys.evidence.get(c.eventId) ?? []), c]);
  processPending(sys);
  let forgotten = 0;
  for (const id of deleted) forgotten += forget(sys, id);
  return { ingested, forgotten };
}

/** A provider deletion: the link is retracted and the derived items go with it. The event row stays as a tombstone. */
export function forget(sys: Sys, eventId: string): number {
  const links = sys.correlator.links.filter((l) => l.eventId === eventId && l.status === "active");
  links.forEach((l) => { l.status = "retracted"; l.retractedBy = "provider_deletion"; l.reason = "message_deleted"; });
  sys.evidence.delete(eventId);
  return sys.items.deleteForEvents([eventId]);
}

export const isModelEligible = (category: string): boolean => category === "human" || category === "sent";
