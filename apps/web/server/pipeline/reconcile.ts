/**
 * STATE RECONCILIATION — "has later related communication already changed or
 * resolved this situation?" Runs before a Today decision is presented.
 *
 * Purely deterministic and generic (no per-company logic): it looks at what
 * Xaviour already holds — same thread, same sender mailbox, shared reference
 * tokens (booking/invoice/order/deposit numbers), chronological order, the
 * small resolution vocabulary per action family, and Sent history.
 *
 * Evidence is scored; only a clear score supersedes the actionable reading.
 * Doubt keeps the original decision — nothing here calls Bedrock.
 *
 *   thread match ............ +3       shared reference token ..... +3
 *   resolution wording ...... +2 (base, required, same mailbox, ≤14d)
 *   each extra resolution ... +1 (cap +2)   conflicting token ...... −2
 *   same topic words (≥2) ... +1 (required for generic families, sender-only)
 *   any newer notice of the SAME family from the sender → no resolution
 *   score ≥ 4 → confirmed · 2–3 → likely · < 2 → keep actionable
 */
import type { MessageMetadata } from "../google/gmail";
import type { ActionableFamily } from "./actionables";
import { familyOf } from "./actionables";
import { tr } from "../i18n/context";

export type ResolutionStrength = "confirmed" | "likely";
export type Relation = "thread" | "resource" | "sender";

export interface Resolution {
  strength: ResolutionStrength;
  relation: Relation;
  /** Resolution messages, oldest first — [0] is the one we point the user at. */
  evidence: MessageMetadata[];
  /** Plain-language reason, shown in the card's facts. */
  why: string;
  score: number;
  /** True when a shared-kind token differed (e.g. another booking id) — the item was replaced rather than fixed. */
  superseded: boolean;
}

const WINDOW_DAYS = 14;

/**
 * Generic resolution vocabulary per family group. A later subject from the same
 * sender matching the group's pattern is a candidate resolution.
 */
const PAYMENT_RES = /\b(payment (received|confirmed|successful|succeeded|complete[d]?|processed|made)|payment for|receipt|paid|thank you for your (payment|purchase)|(booking|reservation|order|renewal|subscription) (confirmed|renewed|reactivated)|(payment method|card|billing details?) (updated|added|changed)|service (restored|reactivated|resumed)|(is|has been) reactivated)\b/i;
const RESOLUTION: Record<string, RegExp> = {
  past_due_invoice: PAYMENT_RES,
  payment_failed: PAYMENT_RES,
  billing_update_required: PAYMENT_RES,
  service_suspension: PAYMENT_RES,
  credential_expiry: /\b(renewed|regenerated|new (api )?(key|token|certificate)|(key|token|certificate) (created|updated|rotated))\b/i,
  account_deletion: /\b(deletion (cancelled|canceled)|account (restored|reactivated|kept|retained)|welcome back)\b/i,
  deadline_generic: /\b(completed|complete|confirmed|verified|approved|thank you for (completing|confirming|submitting|verifying|your payment)|success(ful|fully)?|all set|you'?re (all )?set|delivered)\b/i,
  action_required_generic: /\b(completed|complete|confirmed|verified|approved|thank you for (completing|confirming|submitting|verifying|your payment)|success(ful|fully)?|all set|you'?re (all )?set|delivered)\b/i,
};
/** Never treat these as a resolution even if a positive word appears (codes, chases, cancellations). */
const NOT_RESOLUTION = /\b(code|verify (your|it'?s)|verification|reminder|action required|failed|declined|overdue|past due|unpaid|cancel(l)?ed|expir|due)\b/i;

/** Reference tokens ("booking #k00abc1", "invoice 1000854") as kind→value, case-insensitive. */
export function refTokens(subject: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /\b(booking|reservation|invoice|order|deposit|ticket|case|policy|reference|ref|account)\s*(?:#|no\.?|number|id)?\s*:?\s*#?([a-z0-9][a-z0-9-]{2,})\b/gi;
  for (const m of subject.matchAll(re)) {
    const kind = m[1]!.toLowerCase().replace(/^reference$/, "ref");
    const val = m[2]!.toLowerCase();
    // Skip words that merely follow the noun ("booking confirmed", "order placed").
    if (/^(confirm|confirmed|placed|received|updated|changed|cancelled|canceled|ended|for|on|has|is|was|your|the|payment|number|details|summary|status|and|with|from|will|are|not|now|due|new|via|this|that|you|been|reminder|update|updated|expires|expiring)$/i.test(val)) continue;
    if (!out.has(kind)) out.set(kind, val);
  }
  return out;
}

const STOP = new Set("your you the and for with from this that have will been about what when where which their there here just into over under only more most some such than then them they those very yours please action required reminder notice update important account payment invoice booking order request confirmation confirmed thank thanks days left email mail team support customer service".split(" "));
/** Topic overlap: shared meaningful words (≥4 chars, not stop-words, not the sender's own name/domain). */
export function topicOverlap(a: string, b: string, sender: string): number {
  const own = new Set(sender.toLowerCase().replace(/[^a-z0-9\s@.]/g, " ").split(/[\s@.]+/));
  const words = (t: string) => new Set(t.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 4 && !STOP.has(w) && !own.has(w) && !/^\d+$/.test(w)));
  const wa = words(a); let n = 0;
  for (const w of words(b)) if (wa.has(w)) n++;
  return n;
}

function tokenRelation(a: Map<string, string>, b: Map<string, string>): "shared" | "conflict" | "none" {
  let shared = false, conflict = false;
  for (const [k, v] of a) {
    const w = b.get(k);
    if (!w) continue;
    if (w === v) shared = true; else conflict = true;
  }
  return shared ? "shared" : conflict ? "conflict" : "none";
}

/**
 * Reconcile one actionable family against everything we hold. `corpus` is the
 * metadata index (+ fresher working-set metadata). Returns null when evidence
 * is insufficient — the caller keeps the actionable decision unchanged.
 */
export function reconcileActionable(f: ActionableFamily, corpus: MessageMetadata[]): Resolution | null {
  const pattern = RESOLUTION[f.actionFamily];
  if (!pattern) return null;
  const primaryAt = Date.parse(f.primary.receivedAt);
  const familyThreads = new Set([f.primary.threadId, ...f.context.map((c) => c.threadId)]);
  const primaryTokens = refTokens(f.primary.subject);
  const sender = f.fromEmail.toLowerCase();

  // Later mail from the same mailbox, oldest first.
  const later = corpus
    .filter((m) => !m.sentByMe && m.fromEmail.toLowerCase() === sender && Date.parse(m.receivedAt) > primaryAt)
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  if (later.length === 0) return null;

  const withinWindow = (m: MessageMetadata) => Date.parse(m.receivedAt) - primaryAt <= WINDOW_DAYS * 864e5;
  const generic = f.actionFamily === "action_required_generic" || f.actionFamily === "deadline_generic";
  const senderName = `${f.sender} ${f.fromEmail}`;
  const candidates: { m: MessageMetadata; relation: Relation; tokens: "shared" | "conflict" | "none"; topic: number }[] = [];
  for (const m of later) {
    if (!pattern.test(m.subject) || NOT_RESOLUTION.test(m.subject)) continue;
    const tokens = tokenRelation(primaryTokens, refTokens(m.subject));
    const relation: Relation = familyThreads.has(m.threadId) ? "thread" : tokens === "shared" ? "resource" : "sender";
    if (relation === "sender" && !withinWindow(m)) continue;
    const topic = topicOverlap(f.primary.subject, m.subject, senderName);
    // Generic families ("action required", "deadline") have loose vocabulary:
    // a sender-only candidate must at least be about the same topic.
    if (generic && relation === "sender" && topic < 2) continue;
    candidates.push({ m, relation, tokens, topic });
  }
  if (candidates.length === 0) return null;

  // Anti-evidence: a NEWER notice of the same family from this sender after the
  // first resolution means the chase continues — nothing is resolved.
  const firstResAt = Date.parse(candidates[0]!.m.receivedAt);
  const chasedAgain = later.some((m) => {
    if (Date.parse(m.receivedAt) <= firstResAt) return false;
    const fam = familyOf(m);
    if (!fam || fam.actionFamily !== f.actionFamily) return false;
    // A chase about a clearly different resource does not reopen this one.
    return tokenRelation(primaryTokens, refTokens(m.subject)) !== "conflict";
  });
  if (chasedAgain) return null;

  const best = candidates.find((c) => c.relation === "thread") ?? candidates.find((c) => c.relation === "resource") ?? candidates[0]!;
  const conflict = candidates.every((c) => c.tokens === "conflict" || c.tokens === "none") && candidates.some((c) => c.tokens === "conflict");
  let score = 2 + Math.min(2, candidates.length - 1);
  if (best.relation === "thread") score += 3;
  if (best.relation === "resource") score += 3;
  if (conflict && best.relation === "sender") score -= 2;
  if (candidates.some((c) => c.topic >= 2)) score += 1; // same topic in words, not just the same sender
  if (score < 2) return null;

  const strength: ResolutionStrength = score >= 4 ? "confirmed" : "likely";
  const t = tr().engine.reconcile;
  const extra = candidates.length > 1 ? t.extra(candidates.length - 1) : "";
  const family = (t.familyNoun as Record<string, string>)[f.actionFamily] ?? f.actionFamily.replace(/_/g, " ");
  const why = t.why(best.m.subject.slice(0, 70), t.kind[best.relation], Math.max(1, Math.round((Date.parse(best.m.receivedAt) - primaryAt) / 6e4)), extra, family);
  return { strength, relation: best.relation, evidence: candidates.map((c) => c.m), why, score, superseded: conflict };
}

/**
 * Reply reconciliation for human "needs your answer" decisions: a message of
 * mine in the same thread AFTER theirs means it is already answered.
 */
export function reconcileReply(msg: { threadId: string; receivedAt: string }, corpus: MessageMetadata[]): MessageMetadata | null {
  const at = Date.parse(msg.receivedAt);
  const mine = corpus
    .filter((m) => m.sentByMe && m.threadId === msg.threadId && Date.parse(m.receivedAt) > at)
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  return mine[0] ?? null;
}

/** Did I write to this sender's domain after the notice? (Weak evidence: "you're on it", not resolved.) */
export function wroteBackAfter(f: ActionableFamily, corpus: MessageMetadata[]): MessageMetadata | null {
  const domain = f.fromEmail.split("@")[1]?.toLowerCase();
  if (!domain) return null;
  const at = Date.parse(f.primary.receivedAt);
  const senderThreads = new Set(corpus.filter((m) => (m.fromEmail.split("@")[1] ?? "").toLowerCase() === domain).map((m) => m.threadId));
  return corpus.find((m) => m.sentByMe && Date.parse(m.receivedAt) > at && senderThreads.has(m.threadId)) ?? null;
}
