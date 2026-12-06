/**
 * PipelineEnv — the per-request/per-user bundle of durable-state handles
 * (Phase 2 tenant isolation). HTTP orchestrators resolve the session user,
 * call getPipelineEnv(user, ctx?.account.id ?? null) ONCE, and pass the env
 * (or individual handles) down; no pipeline module reads global files any
 * more, and tenant/user identity NEVER comes from client payloads.
 *
 * The env is cached per (tenant, user, account): the underlying StateStore is
 * obtained once via getStateStore and each domain is loaded once; handles keep
 * data in memory (same semantics as the legacy module-level caches, now keyed
 * by user) and write back through the store.
 */
import type { AuthenticatedUser } from "../identity";
import type { DomainStore, StateStore } from "../state/stateStore";
import { ActionableStates, type StateRecord } from "./actionables";
import { AuditLog, type AuditEntry } from "./actions";
import { LedgerLog } from "./ledger";
import { MailIndex } from "./indexer";
import { PendingQueue } from "./pendingDecisions";
import { PreferenceStore } from "./preferences";
import { SenderProfileCache } from "./senderProfiles";
import { TidySettingsStore } from "./tidySettings";

export interface PipelineEnv {
  user: AuthenticatedUser;
  accountId: string | null;
  ledger: LedgerLog;
  audit: AuditLog;
  prefs: PreferenceStore;
  profiles: SenderProfileCache;
  index: MailIndex;
  pending: PendingQueue;
  actionables: ActionableStates;
  /** "Keep my inbox tidy" flag (per account). */
  settings: TidySettingsStore;
}

/** One env per (tenant, user, account) across Next's per-route module copies. */
const g = globalThis as { __xaviourPipelineEnvs?: Map<string, Promise<PipelineEnv>> };
const envs = (g.__xaviourPipelineEnvs ??= new Map<string, Promise<PipelineEnv>>());

export const userKey = (user: AuthenticatedUser): string => `${user.tenantId}|${user.userId}`;

async function build(user: AuthenticatedUser, accountId: string | null): Promise<PipelineEnv> {
  // Lazy import: stateStore pulls the DB layer — unit tests import pipeline
  // modules (and this file transitively) without ever building an env.
  const { getStateStore } = await import("../state/stateStore");
  const store: StateStore = await getStateStore(user, accountId);
  // Account-scoped domains fail on access without an account; load them
  // tolerantly so an unconnected user still gets a working (empty) env.
  const tryLoad = async <T>(d: DomainStore<T>): Promise<T | null> => {
    try { return await d.load(); } catch { return null; }
  };
  const ledger = new LedgerLog(store.ledger, (await tryLoad(store.ledger)) ?? []);
  const audit = new AuditLog(store.audit, (await tryLoad(store.audit)) ?? []);
  const prefs = new PreferenceStore(store.rules, (await tryLoad(store.rules)) ?? []);
  const index = new MailIndex(store.index, await tryLoad(store.index));
  const profiles = new SenderProfileCache(store.senderProfiles, await tryLoad(store.senderProfiles), index, prefs);
  const pending = new PendingQueue(store.pending, (await tryLoad(store.pending)) ?? []);
  // The store types this domain by the richer ActionableFamily; what the
  // adapters actually read/write is exactly the StateRecord subset — safe view.
  const actionableStore = store.actionables as unknown as DomainStore<Record<string, StateRecord>>;
  const actionables = new ActionableStates(actionableStore, (await tryLoad(actionableStore)) ?? {});
  const settings = new TidySettingsStore(store.settings, await tryLoad(store.settings));
  return { user, accountId, ledger, audit, prefs, profiles, index, pending, actionables, settings };
}

/** The per-user pipeline env (cached). A different bound account gets its own env. */
export function getPipelineEnv(user: AuthenticatedUser, accountId: string | null): Promise<PipelineEnv> {
  const key = `${userKey(user)}|${accountId ?? ""}`;
  let p = envs.get(key);
  if (!p) {
    p = build(user, accountId).catch((err) => { envs.delete(key); throw err; });
    envs.set(key, p);
  }
  return p;
}

/** Test/dev: forget cached envs (fresh loads on next request). */
export function _resetPipelineEnvs(): void { envs.clear(); }

export type { AuditEntry };
