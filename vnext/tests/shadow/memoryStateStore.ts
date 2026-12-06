/**
 * In-memory durable state (the 0017 shape) for tests of the ingest and the restart path: the same contract as
 * PgStateStore for what the ingest writes and the rebuild reads, with no database. Events get UUID-like ids and a
 * global sequence; readings and evidence are upserted; deletions are tombstones; the source row is replaced whole.
 */
import { randomUUID } from "node:crypto";
import { EventLog } from "../../src/eventLog.ts";
import type { ModelUsageRow } from "../../src/shadow/store.ts";
import type { IngestStore } from "../../src/state/ingest.ts";
import type { indexOf, DurableEvent, DurableEvidence, DurableReading, DurableSource, UserState } from "../../src/state/durable.ts";

export class MemoryStateStore implements IngestStore {
  readonly state: UserState;
  readonly spend: ModelUsageRow[] = [];
  index: ReturnType<typeof indexOf> = [];
  sweeps = 0;
  private seq = 0;
  constructor(state: Pick<UserState, "session" | "accounts"> & Partial<UserState>) {
    this.state = { selfIdentities: [], events: [], readings: [], evidence: [], actions: [], live: [], sources: [], sends: [], ...state };
    this.seq = Math.max(0, ...this.state.events.map((e) => e.seq), ...this.state.actions.map((a) => a.seq));
  }
  async loadUserState(): Promise<UserState> { return structuredClone(this.state); }
  async appendEvent(e: Omit<DurableEvent, "id" | "seq" | "deletedAt"> & { id?: string }): Promise<{ id: string; seq: number } | null> {
    const key = EventLog.dedupeKey({ ...e.event, providerRef: { ...e.event.providerRef, accountId: e.accountId } });
    if (this.state.events.some((x) => x.accountId === e.accountId && EventLog.dedupeKey({ ...x.event, providerRef: { ...x.event.providerRef, accountId: x.accountId } }) === key)) return null;
    const row: DurableEvent = { id: e.id ?? randomUUID(), seq: ++this.seq, accountId: e.accountId, category: e.category, deletedAt: null, event: structuredClone(e.event) };
    this.state.events.push(row);
    return { id: row.id, seq: row.seq };
  }
  async markDeleted(accountId: string, objectIds: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const e of this.state.events) if (e.accountId === accountId && objectIds.includes(e.event.providerRef.objectId) && !e.deletedAt) { e.deletedAt = new Date().toISOString(); out.push(e.id); }
    return out;
  }
  async markProcessed(): Promise<void> {}
  async saveReading(r: DurableReading): Promise<void> {
    this.state.readings = [...this.state.readings.filter((x) => x.eventId !== r.eventId), structuredClone(r)];
  }
  async saveEvidence(c: DurableEvidence): Promise<void> {
    this.state.evidence = [...this.state.evidence.filter((x) => !(x.eventId === c.eventId && x.predicate === c.predicate)), structuredClone(c)];
  }
  async saveSource(s: DurableSource): Promise<void> {
    this.state.sources = [...this.state.sources.filter((x) => !(x.accountId === s.accountId && x.source === s.source)), structuredClone(s)];
  }
  async writeIndex(rows: ReturnType<typeof indexOf>): Promise<void> { this.index = structuredClone(rows); }
  async saveModelSpend(rows: ModelUsageRow[]): Promise<void> { this.spend.push(...rows); }
  async retentionSweep(): Promise<number> { this.sweeps++; return 0; }
}
