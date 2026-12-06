/**
 * Ephemeral draft-body store.
 *
 * A reply body is raw user content, not audit evidence: the Phase 2 data
 * classification puts it in EPHEMERAL SERVER, and the redaction boundary
 * deliberately refuses to persist it. But CREATE_DRAFT needs it at execution
 * time — so the body lives HERE, in memory only, scoped to
 * (tenant, user, proposal), with a TTL matching the proposal's, and never
 * touches Postgres. The durable proposal keeps a length + SHA-256 hash so the
 * audit trail can prove which content was drafted without storing it.
 *
 * If the process restarts between propose and execute, the body is gone and
 * the execution is refused with a clear "content expired" — never silently
 * drafted with an empty body.
 */
import { createHash } from "node:crypto";
import type { AuthenticatedUser } from "../identity";

interface Entry {
  body: string;
  expiresAt: number;
}

const TTL_MS = 30 * 60 * 1000; // matches the proposal TTL

// globalThis so Next's per-route module copies share one store.
const g = globalThis as { __xaviourDraftBodies?: Map<string, Entry> };
const bodies = (g.__xaviourDraftBodies ??= new Map<string, Entry>());

const keyOf = (user: AuthenticatedUser, proposalId: string) =>
  `${user.tenantId}|${user.userId}|${proposalId}`;

export const bodyHash = (body: string) => createHash("sha256").update(body, "utf8").digest("hex");

export function putDraftBody(user: AuthenticatedUser, proposalId: string, body: string): void {
  const now = Date.now();
  for (const [k, v] of bodies) if (v.expiresAt < now) bodies.delete(k);
  bodies.set(keyOf(user, proposalId), { body, expiresAt: now + TTL_MS });
}

/** Ownership is in the key: another user cannot address this entry at all. */
export function takeDraftBody(user: AuthenticatedUser, proposalId: string): string | null {
  const k = keyOf(user, proposalId);
  const entry = bodies.get(k);
  if (!entry || entry.expiresAt < Date.now()) {
    bodies.delete(k);
    return null;
  }
  return entry.body;
}

export function dropDraftBody(user: AuthenticatedUser, proposalId: string): void {
  bodies.delete(keyOf(user, proposalId));
}
