/**
 * Source freshness leases (Architecture v1, section 21).
 * A successful check of a source renews its lease for a short window. When the lease runs out,
 * or the connector reports a failure, the source is "not current" and nothing downstream may
 * claim to be clear or fresh on its behalf.
 */
import type { Source, SourceLease } from "./types.ts";
import { MINUTE, type Clock } from "./util.ts";

export const LEASE_MS = 5 * MINUTE;

export class Leases {
  private leases = new Map<string, SourceLease>();
  private readonly clock: Clock;
  constructor(clock: Clock) { this.clock = clock; }

  /** A source read succeeded just now. */
  renew(accountId: string, source: Source): void {
    const at = this.clock.nowMs();
    this.leases.set(accountId, { accountId, source, verifiedAt: new Date(at).toISOString(), verifiedUntil: new Date(at + LEASE_MS).toISOString() });
  }
  /**
   * A source read failed: the lease ends now, with the reason kept for the canvas. A source that has
   * never been read successfully still gets a record, so it shows as "never checked" rather than vanishing.
   */
  fail(accountId: string, source: Source, error: string, reauthRequired = false): void {
    const l = this.leases.get(accountId) ?? { accountId, source, verifiedAt: "never", verifiedUntil: this.clock.now() };
    l.verifiedUntil = this.clock.now(); l.lastError = error; l.reauthRequired = reauthRequired;
    this.leases.set(accountId, l);
  }
  /**
   * A lease an earlier successful read recorded (a stored source cursor), put back exactly as it was. Never extended:
   * once its window has passed the source is not current until a real read renews it.
   */
  restore(lease: SourceLease): void { this.leases.set(lease.accountId, { ...lease }); }
  get(accountId: string): SourceLease | undefined { return this.leases.get(accountId); }
  all(): SourceLease[] { return [...this.leases.values()]; }
  isLive(accountId: string): boolean {
    const l = this.leases.get(accountId);
    return Boolean(l && !l.reauthRequired && Date.parse(l.verifiedUntil) > this.clock.nowMs());
  }
  forSource(source: Source): SourceLease | undefined { return this.all().find((l) => l.source === source); }
}
