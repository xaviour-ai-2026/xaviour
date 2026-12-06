/**
 * In-memory persistence for the shadow runner (Phase 3A): used by `shadow --once --fixtures` and by tests,
 * so the whole pull-understand-persist-replay cycle can run with no database. Same contract as the
 * Postgres store, including "items are replaced per event" and "deleted events stay as tombstones".
 */
import type { RequestLogEntry } from "../connectors/gmailTransport.ts";
import type { DerivedItem, Situation, TurnRecord, XEvent } from "../types.ts";
import type { EvidenceItem } from "../evidence.ts";
import type { CursorRow, ModelUsageRow, ShadowPersistence, StoredEvent, StoredItems } from "./store.ts";

export class MemoryShadowStore implements ShadowPersistence {
  cursor: CursorRow = { historyId: null, backfillPageToken: null, backfillComplete: false, verifiedAt: null, verifiedUntil: null, lastError: null, reauthRequired: false };
  readonly events: (StoredEvent & { id: string; processedAt: string | null })[] = [];
  readonly items = new Map<string, StoredItems>();
  readonly evidence = new Map<string, EvidenceItem>();
  readonly situations = new Map<string, Situation>();
  readonly turns: TurnRecord[] = [];
  readonly requestLog: RequestLogEntry[] = [];
  readonly modelUsage: ModelUsageRow[] = [];
  readonly observations: { situationId: string | null; data: unknown }[] = [];
  private readonly now: () => string;
  constructor(now: () => string = () => new Date().toISOString()) { this.now = now; }

  async loadCursor() { return { ...this.cursor }; }
  async saveCursor(row: CursorRow) { this.cursor = { ...row }; }
  async loadEvents() { return this.events.map((e) => ({ id: e.id, event: structuredClone(e.event), category: e.category, dedupeKey: e.dedupeKey, deletedAt: e.deletedAt })); }
  async saveEvent(e: XEvent, category: string) {
    if (this.events.some((x) => x.dedupeKey === e.dedupeKey)) return;
    const { id, dedupeKey, observedAt: _o, trust: _t, ...incoming } = e;
    this.events.push({ id, dedupeKey, category, deletedAt: null, processedAt: null, event: structuredClone(incoming) });
  }
  async markProcessed(eventIds: string[]) { for (const e of this.events) if (eventIds.includes(e.id) && !e.processedAt) e.processedAt = this.now(); }
  async markDeleted(objectIds: string[]) {
    const out: string[] = [];
    for (const e of this.events) if (objectIds.includes(e.event.providerRef.objectId) && !e.deletedAt) { e.deletedAt = this.now(); out.push(e.id); }
    return out;
  }
  async saveItems(eventId: string, revision: string, outcome: "ok" | "cannot_decide", items: DerivedItem[]) { this.items.set(eventId, { eventId, revision, outcome, items: structuredClone(items) }); }
  async loadItems() { return [...this.items.values()].map((i) => structuredClone(i)); }
  async saveEvidence(items: EvidenceItem[]) { for (const i of items) this.evidence.set(i.id, structuredClone(i)); }
  async loadEvidence() {
    const rows = [...this.evidence.values()];
    const stamp = new Map(rows.filter((c) => c.predicate === "read").map((c) => [c.eventId, c.readAt]));
    return rows.filter((c) => stamp.get(c.eventId) === c.readAt).map((i) => structuredClone(i));
  }
  async saveSituations(rows: Situation[]) { for (const s of rows) this.situations.set(s.id, structuredClone(s)); }
  async saveTurns(turns: TurnRecord[]) { this.turns.push(...structuredClone(turns)); }
  async saveRequestLog(entries: RequestLogEntry[]) { this.requestLog.push(...entries); }
  async saveModelUsage(rows: ModelUsageRow[]) { this.modelUsage.push(...rows); }
  async spentTodayUsd() { return this.modelUsage.reduce((n, r) => n + r.costUsd, 0); }
  async saveObservation(situationId: string | null, data: unknown) { this.observations.push({ situationId, data: structuredClone(data) }); }
  async retentionSweep() { return 0; }
  /** Everything that would be on disk, for the stored-data audit. */
  dump(): unknown { return { cursor: this.cursor, events: this.events, items: [...this.items.values()], evidence: [...this.evidence.values()], situations: [...this.situations.values()], turns: this.turns, requestLog: this.requestLog, modelUsage: this.modelUsage, observations: this.observations }; }
}
