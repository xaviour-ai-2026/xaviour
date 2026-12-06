/**
 * Small deterministic helpers for the synthetic slice: hashing, id generation and a controllable clock.
 * Deterministic on purpose, so every test run produces the same ids and the same turn records.
 */
import { createHash } from "node:crypto";

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Sequential ids per prefix ("sit-1", "sit-2"): readable in turn records, stable across runs. */
export class Ids {
  private counters = new Map<string, number>();
  next(prefix: string): string {
    const n = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, n);
    return `${prefix}-${n}`;
  }
}

/** A clock the tests move by hand. Leases and deadlines depend on it, so real time must not leak in. */
export class Clock {
  private ms: number;
  constructor(startIso: string) { this.ms = Date.parse(startIso); }
  now(): string { return new Date(this.ms).toISOString(); }
  nowMs(): number { return this.ms; }
  advance(ms: number): void { this.ms += ms; }
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
