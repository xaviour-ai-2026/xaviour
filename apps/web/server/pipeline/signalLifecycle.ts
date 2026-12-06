import type { Signal } from "@xaviour/core/schemas";
import type { AuthenticatedUser } from "../identity";
import { withTenantTransaction } from "../db";

/** Only lifecycle metadata is durable: never subjects, summaries, or protected values. */
export interface SignalLife {
  expiresAt: string | null;
  verifiedUntil: number;
  resolvedAt: string | null;
}
export type SignalLives = Record<string, SignalLife>;
export interface SignalLifeStore {
  read(): Promise<SignalLives>;
  update(change: (records: SignalLives) => void): Promise<void>;
}
export const SIGNAL_FRESHNESS_MS = 5 * 60_000;

/** Existing account-scoped RLS storage; row lock serializes sync and resolution across workers. */
export function signalLifeStore(user: AuthenticatedUser, accountId: string): SignalLifeStore {
  const transact = <T>(fn: (records: SignalLives) => T, write: boolean) => withTenantTransaction(user, async ({ client, tenantId }) => {
    if (write) await client.query(
      `INSERT INTO sync_state (tenant_id, google_account_id, meta) VALUES ($1,$2,'{}')
       ON CONFLICT (tenant_id, google_account_id) DO NOTHING`, [tenantId, accountId]);
    const result = await client.query(
      `SELECT meta->'signalLifecycle' AS records FROM sync_state WHERE tenant_id=$1 AND google_account_id=$2${write ? " FOR UPDATE" : ""}`,
      [tenantId, accountId]);
    const records = (result.rows[0]?.records ?? {}) as SignalLives;
    const value = fn(records);
    if (write) await client.query(
      `UPDATE sync_state SET meta=jsonb_set(meta,'{signalLifecycle}',$3::jsonb), updated_at=now()
       WHERE tenant_id=$1 AND google_account_id=$2`, [tenantId, accountId, JSON.stringify(records)]);
    return value;
  });
  return { read: () => transact((r) => r, false), update: (fn) => transact(fn, true) };
}

/** A successful source read renews verification, not resolution. Omission revokes liveness. */
export async function verifySignals(store: SignalLifeStore, signals: Signal[], verifiedAt: number): Promise<void> {
  await store.update((records) => {
    for (const record of Object.values(records)) record.verifiedUntil = 0;
    for (const signal of signals) {
      const prior = records[signal.signalId];
      records[signal.signalId] = {
        expiresAt: signal.expiry.at,
        verifiedUntil: verifiedAt + SIGNAL_FRESHNESS_MS,
        resolvedAt: prior?.resolvedAt ?? null,
      };
    }
  });
}

export async function invalidateSignals(store: SignalLifeStore): Promise<void> {
  await store.update((records) => { for (const record of Object.values(records)) record.verifiedUntil = 0; });
}

export async function resolveLiveSignal(store: SignalLifeStore, signalId: string, now = Date.now()): Promise<boolean> {
  let found = false;
  await store.update((records) => {
    const record = Object.hasOwn(records, signalId) ? records[signalId] : undefined;
    if (!record) return;
    found = true;
    record.resolvedAt ??= new Date(now).toISOString();
    record.verifiedUntil = 0;
  });
  return found;
}

export function activeSignals(signals: Signal[], records: SignalLives, now = Date.now()): Signal[] {
  return signals.flatMap((signal) => {
    const life = Object.hasOwn(records, signal.signalId) ? records[signal.signalId] : undefined;
    if (!life || life.resolvedAt || !(life.verifiedUntil > now)) return [];
    if (life.expiresAt !== null && !(Date.parse(life.expiresAt) > now)) return [];
    // A verification lease is distinct from source expiry. Clients must respect both.
    return [{ ...signal, liveUntil: new Date(life.verifiedUntil).toISOString() }];
  });
}
