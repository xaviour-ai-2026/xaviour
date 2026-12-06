/**
 * Tidy eligibility — the ONE predicate behind "Tidy N safely" (2026-09-06).
 *
 * Before this module the card counted index CATEGORIES (promo / newsletter /
 * expired code) while the job's gate ran the full decision engine on live
 * metadata — so the card promised protected-sector marketing, current
 * notices, settled records and actionable mail that the gate then held every
 * time. Now the preview, the job snapshot (startJob) and the gate ask the SAME
 * engine (decide → semantics → policy) the same question: is this inbox
 * message safe noise the gate would move right now?
 *
 * Nothing here re-implements a hold. The policy lives in policy.ts only; this
 * file builds the shared decision context and runs the engine over rows the
 * process already holds (pure, no I/O, ~25 ms for 3,400 candidates).
 *
 * Under-count on purpose: index rows loaded from Postgres carry no Gmail
 * labels, so a message that is HIGH only thanks to a label signal is left out
 * of the preview and picked up once the gate sees the live labels. The gate's
 * live re-check stays the last word — the preview never widens it.
 */
import { decide, type Context, type Decision } from "./decision";
import { billingKey, isPaymentProblem } from "./semantics";
import type { IndexedMessage } from "./indexer";
import type { PreferenceStore } from "./preferences";
import type { SenderProfileCache } from "./senderProfiles";

export type SafeNoiseCategory = "promotions" | "newsletters" | "expired";

/** Friendly category from the deterministic index classification — the candidate pool, not the verdict. */
export function safeNoiseCategory(m: IndexedMessage, now = Date.now()): SafeNoiseCategory | null {
  if (m.category === "promo") return "promotions";
  if (m.category === "newsletter") return "newsletters";
  if (m.category === "signal_candidate" && now - Date.parse(m.receivedAt) > 2 * 864e5) return "expired";
  return null;
}

/** Everything decide() needs beyond the message itself: index-wide sender counts, my threads/domains, per-user memory. */
export interface DecisionContext {
  senderCounts: Map<string, number>;
  base: Omit<Context, "senderCount">;
}

/** Build the decision context once per pass (sender frequency, threads I replied in, domains I wrote to). */
export function buildDecisionContext(index: IndexedMessage[], handles: { prefs?: PreferenceStore; profiles?: SenderProfileCache } = {}): DecisionContext {
  const senderCounts = new Map<string, number>();
  const myThreads = new Set<string>();
  const sentToDomains = new Set<string>();
  // td76: a payment problem in the last 180 days means this sender's bills/orders are not proven settled.
  const billingIssueSenders = new Set<string>();
  const since = Date.now() - 180 * 864e5;
  for (const m of index) {
    if (!m.sentByMe && Date.parse(m.receivedAt) >= since && isPaymentProblem(m.subject)) billingIssueSenders.add(billingKey(m.fromEmail));
    senderCounts.set(m.fromEmail, (senderCounts.get(m.fromEmail) ?? 0) + 1);
    if (m.sentByMe) myThreads.add(m.threadId);
  }
  for (const m of index) {
    if (myThreads.has(m.threadId) && !m.sentByMe) sentToDomains.add(m.fromEmail.split("@")[1] ?? "");
  }
  return { senderCounts, base: { myThreads, sentToDomains, billingIssueSenders, prefs: handles.prefs, profiles: handles.profiles } };
}

/** Run the decision engine for one Tidy lane over one message with the shared context (the gate asks the same question). */
export function decideForLane(m: IndexedMessage, dc: DecisionContext, lane: "safe_noise" | "reference"): Decision {
  return decide(m, lane, { ...dc.base, senderCount: dc.senderCounts.get(m.fromEmail) ?? 0 });
}

/** Run the decision engine for the safe-noise lane over one message with the shared context. */
export function decideSafeNoise(m: IndexedMessage, dc: DecisionContext): Decision {
  return decideForLane(m, dc, "safe_noise");
}

export interface EligibleMessage {
  m: IndexedMessage;
  category: SafeNoiseCategory;
  decision: Decision;
}

/**
 * The inbox messages the card may promise and the job may snapshot: safe-noise
 * candidates by category that the decision engine rates HIGH right now.
 * Anything the engine would hold (protected sector, record, current notice,
 * actionable, uncertain → Review) is not counted — it was never going to move.
 */
export function eligibleSafeNoise(index: IndexedMessage[], dc: DecisionContext, now = Date.now()): EligibleMessage[] {
  const out: EligibleMessage[] = [];
  for (const m of index) {
    // Same first filter as the preview (summarizeCleanup): the number shown and the set approved must come from one predicate.
    if (!m.inInbox || m.sentByMe) continue;
    const category = safeNoiseCategory(m, now);
    if (!category) continue;
    const decision = decideSafeNoise(m, dc);
    if (decision.confidence === "high") out.push({ m, category, decision });
  }
  return out;
}

/* ── Cleanup summary (product pass 2026-09-06) ─────────────────────────────── */

export type ProtectedKey = "records" | "financial" | "security" | "travel" | "renewals" | "conversations" | "current" | "other";

/** Map an engine hold to the consequence family the Tidy card names. Pure; nothing here decides. */
export function protectedKeyOf(d: Decision): ProtectedKey {
  const v = d.semantic;
  if (d.confidence === "actionable" || v.intent === "action_required") return "renewals";
  const fam = d.protectedFamily ?? "";
  if (fam === "record_belongs_in_reference" || v.intent === "transaction_record") return "records";
  if (fam === "sector:finance") return "financial";
  if (fam === "security_account" || fam === "sector:government_legal") return "security";
  if (fam === "sector:travel") return "travel";
  if (fam === "conversation" || fam === "your_thread") return "conversations";
  if (fam.startsWith("status_") || fam === "upcoming_event") return "current";
  return "other";
}

export interface CleanupSummary {
  eligible: EligibleMessage[];
  /** Candidates the engine holds, by consequence family (never enter a cleanup). */
  protectedCounts: Record<ProtectedKey, number>;
  /** Candidates the engine is unsure about — left untouched, never counted as ready. */
  uncertain: number;
}

/**
 * One pass over the inbox: what the cleanup will archive and what it leaves
 * alone, from the same decisions the job and the gate use. Under-counts on
 * purpose (see eligibleSafeNoise).
 */
export function summarizeCleanup(index: IndexedMessage[], dc: DecisionContext, now = Date.now()): CleanupSummary {
  const eligible: EligibleMessage[] = [];
  const protectedCounts: Record<ProtectedKey, number> = { records: 0, financial: 0, security: 0, travel: 0, renewals: 0, conversations: 0, current: 0, other: 0 };
  let uncertain = 0;
  for (const m of index) {
    if (!m.inInbox || m.sentByMe) continue;
    const category = safeNoiseCategory(m, now);
    const decision = decideSafeNoise(m, dc);
    // Only a category candidate can be "ready"; every inbox message the engine holds counts as protected,
    // so receipts, financial and security mail that were never candidates still show up as left alone.
    if (category && decision.confidence === "high") eligible.push({ m, category, decision });
    else if (decision.confidence === "uncertain") { if (category) uncertain++; }
    else protectedCounts[protectedKeyOf(decision)]++;
  }
  return { eligible, protectedCounts, uncertain };
}
