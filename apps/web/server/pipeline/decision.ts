/**
 * Decision engine — the ONE ordered pipeline every mutation proposal passes:
 *   user preference (decision memory) → semantic description (semantics.ts)
 *   → policy mapping (policy.ts) → deterministic action (actions.ts)
 *
 * Principles (owner, 2026-08-15):
 *  - Gmail labels/categories are SIGNALS, never truth. No single signal
 *    authorizes a mutation; ≥3 independent supporting signals required.
 *  - Explicit user preferences override everything, incl. AI.
 *  - Confidence: high (auto-eligible) · uncertain (→ Review) · protected
 *    (never auto) · actionable (needs the user; never a Tidy matter).
 *  - AI (shadow) may describe an UNCERTAIN mail in the same semantic
 *    vocabulary; the same policy mapper decides. It never picks an action.
 * This file is now glue; the vocabulary lives in semantics.ts and the
 * mapping in policy.ts. Types are re-exported so existing callers keep working.
 * Phase 2: decision memory and sender profiles arrive through the Context
 * (per-user handles from PipelineEnv) — no global file reads. Absent handles
 * simply mean "no rules / no profile" (pure unit-test path).
 */
import type { MessageMetadata } from "../google/gmail";
import type { PreferenceStore } from "./preferences";
import { describe, ACTIONABLE_RE, type SemanticContext } from "./semantics";
import { mapPolicy, type Lane } from "./policy";
import type { SenderProfileCache } from "./senderProfiles";

export type { Confidence, Decision, Lane } from "./policy";
export type { Signal, SemanticView } from "./semantics";
export { ACTIONABLE_RE };

/** Context callers already build (actions.ts). Per-user handles are optional — omitted in pure tests. */
export type Context = Omit<SemanticContext, "profile"> & {
  profile?: SemanticContext["profile"];
  /** Per-user decision memory; no handle = no user rules apply. */
  prefs?: PreferenceStore;
  /** Per-user sender-profile cache, consulted when `profile` is not supplied. */
  profiles?: SenderProfileCache;
};

/** Evaluate one message for a proposed lane. Deterministic; profile/rules come from the injected per-user handles. */
export function decide(m: MessageMetadata, proposedLane: Exclude<Lane, "needs_judgment">, ctx: Context) {
  const rule = ctx.prefs?.ruleFor(m.fromEmail, m.subject, m.receivedAt) ?? null; // subject- and age-aware conditional rules
  const profile = ctx.profile ?? safeProfile(ctx.profiles, m.fromEmail);
  const view = describe(m, { ...ctx, profile });
  return mapPolicy(m, view, proposedLane, { senderCount: ctx.senderCount }, rule ?? undefined);
}

function safeProfile(profiles: SenderProfileCache | undefined, email: string) {
  try { return profiles?.profileFor(email); } catch { return undefined; }
}
