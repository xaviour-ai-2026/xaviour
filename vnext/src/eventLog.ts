/**
 * Append-only event log (Architecture v1, section 3).
 * Duplicate deliveries are dropped at the door by dedupeKey. An accepted event stays "pending"
 * until the pipeline has processed it; the canvas may not say CLEAR while anything is pending.
 */
import type { IncomingEvent, XEvent } from "./types.ts";
import { sha256, type Clock, type Ids } from "./util.ts";

export class EventLog {
  readonly events: XEvent[] = [];
  /** id -> event. The log is append-only and get() hands out the stored object, so the index never goes stale.
   *  Before (2026-10-25) get() scanned the array: once per link on every correlate, a quadratic cold rebuild. */
  private byId = new Map<string, XEvent>();
  private seen = new Set<string>();
  private pending: string[] = [];
  private readonly ids: Ids;
  private readonly clock: Clock;

  constructor(ids: Ids, clock: Clock) { this.ids = ids; this.clock = clock; }

  /** Same source, account, object and revision means the same event, however many times it is delivered. */
  static dedupeKey(e: IncomingEvent): string {
    const r = e.providerRef;
    return sha256([e.source, r.accountId, r.objectId, r.revision, e.type].join("|"));
  }

  ingest(e: IncomingEvent, opts: { alreadyProcessed?: boolean } = {}): { status: "accepted"; event: XEvent } | { status: "duplicate" } {
    const dedupeKey = EventLog.dedupeKey(e);
    if (this.seen.has(dedupeKey)) return { status: "duplicate" };
    this.seen.add(dedupeKey);
    const system = e.source === "user" || e.source === "executor";
    const event: XEvent = {
      ...e, id: this.ids.next("evt"), dedupeKey, observedAt: this.clock.now(),
      trust: system ? "system" : "provider_content_untrusted",
    };
    this.events.push(event); this.byId.set(event.id, event);
    if (!opts.alreadyProcessed) this.pending.push(event.id);
    return { status: "accepted", event };
  }

  get(id: string): XEvent {
    const e = this.byId.get(id);
    if (!e) throw new Error(`unknown event ${id}`);
    return e;
  }
  byObject(objectId: string): XEvent | undefined { return this.events.find((x) => x.providerRef.objectId === objectId); }
  knowsObject(objectId: string): boolean { return this.byObject(objectId) !== undefined; }

  nextPending(): XEvent | undefined { const id = this.pending[0]; return id ? this.get(id) : undefined; }
  markProcessed(id: string): void { this.pending = this.pending.filter((x) => x !== id); }
  /** Scoped to tenant and user. */
  pendingFor(session: { tenantId: string; userId: string }): number { return this.pending.filter((id) => { const e = this.get(id); return e.userId === session.userId && e.tenantId === session.tenantId; }).length; }
}
