/**
 * In-memory Situation store with optimistic concurrency (Architecture v1, sections 2 and 4.6).
 * A Situation row is only a header: its facts, asks and commitments are derived from active
 * evidence links on read (derive.ts), which is what keeps merges and splits recoverable.
 * save() refuses a write built on an older version; the caller retries on fresh state.
 */
import type { Session, Situation } from "./types.ts";
import type { Clock, Ids } from "./util.ts";

export class VersionConflict extends Error {
  constructor(id: string) { super(`situation ${id} changed since it was loaded`); this.name = "VersionConflict"; }
}

export class SituationStore {
  private rows = new Map<string, Situation>();
  /** Test hook: runs just before a save is applied, to simulate a concurrent writer. */
  beforeSave: ((s: Situation) => void) | null = null;
  private readonly ids: Ids;
  private readonly clock: Clock;
  constructor(ids: Ids, clock: Clock) { this.ids = ids; this.clock = clock; }

  create(session: Session, title: string): Situation {
    const now = this.clock.now();
    const s: Situation = {
      id: this.ids.next("sit"), tenantId: session.tenantId, userId: session.userId, version: 1, contextVersion: 0,
      title, kind: "awareness", state: "forming", stateCause: "created", understanding: "full",
      boundary: "unknown", parties: [], assessment: { urgency: "low", importance: "low", risk: "low", confidence: 1 },
      presences: [], relatedTo: [], lineage: { mergedFrom: [] }, createdAt: now, updatedAt: now, contextChangedAt: now,
    };
    this.rows.set(s.id, s);
    return structuredClone(s);
  }

  /** Always a copy: nobody mutates stored state except through save(). */
  get(id: string): Situation {
    const s = this.rows.get(id);
    if (!s) throw new Error(`unknown situation ${id}`);
    return structuredClone(s);
  }
  has(id: string): boolean { return this.rows.has(id); }
  /** Scoped to tenant AND user: two tenants that happen to share a user id never see each other's rows. */
  all(session: Session): Situation[] { return [...this.rows.values()].filter((s) => s.tenantId === session.tenantId && s.userId === session.userId).map((s) => structuredClone(s)); }
  /** The same rows WITHOUT copying, for read-only scans that only look at id and state (the correlator's candidate
   *  filter runs once per event over every Situation; cloning each one was ~8% of a cold rebuild). Never mutate. */
  scan(session: Session): ReadonlyArray<Readonly<Situation>> { return [...this.rows.values()].filter((s) => s.tenantId === session.tenantId && s.userId === session.userId); }

  save(s: Situation, expectedVersion: number): Situation {
    const hook = this.beforeSave;
    if (hook) { this.beforeSave = null; hook(s); }
    const current = this.rows.get(s.id);
    if (!current || current.version !== expectedVersion) throw new VersionConflict(s.id);
    const next = { ...structuredClone(s), version: expectedVersion + 1, updatedAt: this.clock.now() };
    this.rows.set(s.id, next);
    return structuredClone(next);
  }

  /**
   * Shift every version up by `by`, keeping their order. A system rebuilt from storage starts its versions again from the
   * replay; lifted above everything an earlier build handed out, a card a client still holds is refused as stale.
   */
  offsetVersions(by: number): void {
    for (const s of this.rows.values()) s.version += by;
  }

  /** Rebuild only: the stable version derived from the Situation's own durable history (state/durable.ts). */
  setVersion(id: string, version: number): void {
    const s = this.rows.get(id);
    if (s) s.version = version;
  }

  /** A material change (new evidence, link moved): proposals built on the old context become stale. */
  bumpContext(id: string): void {
    const s = this.rows.get(id);
    if (!s) return;
    s.contextVersion += 1; s.version += 1; s.updatedAt = this.clock.now(); s.contextChangedAt = s.updatedAt;
  }
}
