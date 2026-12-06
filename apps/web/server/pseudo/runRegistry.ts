/**
 * Pseudonym run registry — per-run, per-user, per-tenant scoping of the
 * pseudonymization boundary (Phase 2). Replaces process-global pseudonymizer
 * semantics: a mapping exists only inside the run that produced it, and
 * rehydration goes through the registry with ownership checks, so a model
 * output can never resolve placeholders it was not given in THAT run —
 * not from another run, another user, or another tenant. Ephemeral by
 * design: memory-only with TTL sweep; nothing is persisted.
 */
import { randomBytes } from "node:crypto";
import type { AuthenticatedUser } from "../identity";
import { Pseudonymizer } from "./pseudonymizer";

export interface PseudoRun {
  runId: string;
  tenantId: string;
  userId: string;
  pseudo: Pseudonymizer;
  createdAt: number;
}

const RUN_TTL_MS = 60 * 60 * 1000; // an hour covers snapshot→review→draft cycles

// globalThis: one registry across Next's per-route module copies.
const g = globalThis as { __xaviourPseudoRuns?: Map<string, PseudoRun> };
const runs = (g.__xaviourPseudoRuns ??= new Map<string, PseudoRun>());

const keyOf = (tenantId: string, userId: string, runId: string) => `${tenantId}|${userId}|${runId}`;

export function createPseudoRun(user: AuthenticatedUser): PseudoRun {
  // Opportunistic TTL sweep keeps abandoned runs from accumulating.
  const now = Date.now();
  for (const [k, r] of runs) {
    if (now - r.createdAt > RUN_TTL_MS) runs.delete(k);
  }
  const run: PseudoRun = {
    runId: randomBytes(12).toString("hex"),
    tenantId: user.tenantId,
    userId: user.userId,
    pseudo: new Pseudonymizer(),
    createdAt: now,
  };
  runs.set(keyOf(run.tenantId, run.userId, run.runId), run);
  return run;
}

/** Ownership-checked lookup: another user/tenant can NEVER obtain this run. */
export function getPseudoRun(user: AuthenticatedUser, runId: string): PseudoRun | null {
  const run = runs.get(keyOf(user.tenantId, user.userId, runId));
  if (!run || Date.now() - run.createdAt > RUN_TTL_MS) return null;
  return run;
}

/**
 * Rehydrate model output for exactly this user's run. Tokens the run never
 * produced stay as-is (Pseudonymizer resolves only its own mappings) — an
 * unknown PERSON_99 does not resolve just because some other run knows one.
 * A missing/foreign run rehydrates nothing at all.
 */
export function rehydrateForRun(user: AuthenticatedUser, runId: string, text: string): string {
  const run = getPseudoRun(user, runId);
  return run ? run.pseudo.reidentify(text) : text;
}

/** Explicit destruction (end of request lifecycle where known). */
export function destroyPseudoRun(user: AuthenticatedUser, runId: string): void {
  runs.delete(keyOf(user.tenantId, user.userId, runId));
}
