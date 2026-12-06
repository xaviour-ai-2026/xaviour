/**
 * Pending decisions — UNCERTAIN lane outcomes parked for the user's verdict
 * in the Review space. Each becomes a Review card; the verdict writes the
 * NARROWEST durable rule (exact sender mailbox, never a whole domain) and
 * the item leaves the queue. Phase 2: persisted through an injected
 * DomainStore (StateStore.pending) — Postgres per tenant by default, legacy
 * JSON with XAVIOUR_STATE=json. env.ts builds the per-user handle.
 */
import type { DomainStore } from "../state/stateStore";
import type { ReviewItem } from "@xaviour/core/schemas";
import type { Decision } from "./decision";
import { tr, currentLanguage, currentDateLocale } from "../i18n/context";
import { signalText } from "./policy";

export interface PendingDecision {
  pendingId: string;
  messageId: string;
  threadId: string;
  sender: string;
  fromEmail: string;
  subject: string;
  receivedAt: string;
  lane: "safe_noise" | "reference";
  decision: Decision;
  /** Gmail metadata snapshot so the policy mapper can re-map an AI view later (optional for legacy items). */
  meta?: { labelIds: string[]; unread: boolean; fromName: string; isFromNoReply: boolean; hasListUnsubscribe: boolean };
  createdAt: string;
  resolvedAt?: string;
  resolution?: string;
}

/**
 * Per-user Review queue over the injected store. env.ts loads once; methods
 * stay synchronous, saves are write-behind through a serialized queue.
 */
export class PendingQueue {
  private q: Promise<void> = Promise.resolve();
  private store: DomainStore<PendingDecision[]>;
  private items: PendingDecision[];
  constructor(store: DomainStore<PendingDecision[]>, items: PendingDecision[]) {
    this.store = store;
    this.items = items;
  }

  private persist(): void {
    const snapshot = [...this.items];
    this.q = this.q.then(() => this.store.save(snapshot)).catch((err) => console.error("pending-decisions save failed:", err));
  }
  flush(): Promise<void> { return this.q; }

  addPending(items: Omit<PendingDecision, "pendingId" | "createdAt">[]): PendingDecision[] {
    const seen = new Set(this.items.map((p) => p.messageId));
    const added = items
      .filter((i) => !seen.has(i.messageId))
      .map((i) => ({ ...i, pendingId: `pend-${i.messageId}`, createdAt: new Date().toISOString() }));
    this.items = [...this.items, ...added];
    this.persist();
    return added;
  }

  listOpen(): PendingDecision[] {
    return this.items.filter((p) => !p.resolvedAt);
  }

  resolve(pendingId: string, resolution: string): PendingDecision | null {
    const p = this.items.find((x) => x.pendingId === pendingId);
    if (!p) return null;
    p.resolvedAt = new Date().toISOString();
    p.resolution = resolution;
    this.persist();
    return p;
  }
}

/**
 * Render an open pending decision as a Review card. Plain language only:
 * what Xaviour thinks it is, what it would do, why (one line), one primary
 * confirmation and 1–2 corrections that depend on the ambiguity. Answering
 * never learns a rule by itself; the inline "same way next time?" does.
 */
export function toReviewItem(p: PendingDecision, groupCount = 1): ReviewItem {
  const v = p.decision.semantic;
  const opposing = p.decision.signals.filter((s) => s.weight === -1).map((s) => signalText(s));
  const supporting = p.decision.signals.filter((s) => s.weight === 1).map((s) => signalText(s));
  const t = tr().snapshot.pending;
  const laneWord = p.lane === "reference" ? t.laneReference : t.laneNoise;
  const who = p.sender || p.fromEmail;
  const kindWord = v?.senderType === "bulk" ? t.kind.bulk : v?.senderType === "service" ? t.kind.service
    : v?.senderType === "institution" ? (["finance", "government_legal", "health", "housing", "travel"].includes(v.sector) ? t.kind.institution : t.kind.company)
    : v?.senderType === "person" ? t.kind.person : null;
  const belief = v?.intent === "unknown" || !v ? t.cantTell(who) : t.thinksIs(who, t.intent[v.intent] ?? t.hardToPlace, kindWord);
  const recommendation = p.lane === "reference" ? t.recommendReference : t.recommendNoise;
  const why =
    v?.intent === "unknown" || !v
      ? t.whyUnknown(kindWord, opposing[0])
      : `${supporting.length > 0 ? supporting.slice(0, 2).join("; ") : t.someSigns}${opposing.length > 0 ? t.but(opposing.slice(0, 2).join("; ").toLowerCase()) : ""}.`;
  // Quick actions depend on the ambiguity (never the same buttons everywhere):
  //  · genuine ambiguity (unknown purpose/identity): safest primary = keep → "Keep these · Not useful · Not sure yet"
  //  · record proposed for noise: "Yes — keep in Reference · Keep in inbox"
  //  · clear lane question: "Yes, file/tidy · No — leave it in my inbox"
  const genuine = !v || v.intent === "unknown" || v.senderType === "unknown" || v.risk === "uncertain";
  const choices =
    genuine
      ? [
          { key: "keep_inbox", label: t.keepThese, lead: t.leaveInInbox, detail: groupCount > 1 ? t.appliesAll(groupCount) : t.stopsProposing },
          { key: "auto_file", label: t.notUseful, lead: p.lane === "reference" ? t.fileReference : t.tidyAway, detail: groupCount > 1 ? t.appliesAllSuffix(recommendation, groupCount) : recommendation },
          { key: "skip", label: t.notSure, lead: t.askLater, detail: t.noChange },
        ]
      : v.intent === "transaction_record" && p.lane === "safe_noise"
        ? [
            { key: "reference_instead", label: t.yesReference, lead: t.referenceNotNoise, detail: t.filedReference },
            { key: "keep_inbox", label: t.keepInInbox, lead: t.keep, detail: t.stopsProposing },
          ]
        : [
            { key: "auto_file", label: p.lane === "reference" ? t.yesFile : t.yesTidy, lead: t.confirm, detail: recommendation },
            { key: "keep_inbox", label: t.noLeave, lead: t.keep, detail: t.stopsProposing },
          ];
  return {
    reviewId: p.pendingId,
    state: "open",
    subject: groupCount > 1 ? t.groupSubject(p.sender, groupCount) : `${p.sender} · ${p.subject}`,
    reason: t.reason(laneWord),
    question: belief,
    narrative: recommendation,
    confidence: Math.round((p.decision.supporting / (p.decision.supporting + p.decision.opposing + 1)) * 100),
    evidence: why,
    belief, recommendation, why, learnable: true,
    thinks: p.lane === "reference" ? t.thinksReference : v?.senderType === "unknown" || v?.risk === "uncertain" ? t.thinksAmbiguity : t.thinksNoise,
    // en-GB kept for English (existing "5 Sep" format); other languages use their own date locale.
    meta: `${groupCount > 1 ? t.groupMeta(groupCount) : ""}${new Date(p.receivedAt).toLocaleDateString(currentLanguage() === "en" ? "en-GB" : currentDateLocale(), { day: "numeric", month: "short" })} · ${p.fromEmail}`,
    choices,
    sourceRef: { providerMessageId: p.messageId, providerConversationId: p.threadId, sender: p.fromEmail, receivedAt: p.receivedAt },
  };
}

/* ── Grouping (2026-09-06) ─────────────────────────────────────────────────
 * A Review card represents a GROUP of pending items, keyed by the narrowest safe
 * combination: sender + lane + semantic class (the decision's intent). Marketing
 * from a brand learns together; a renewal, payment, account or security notice
 * from the SAME brand is a different class and never inherits that verdict.
 * (Actionable/protected mail never enters the queue at all — the gate keeps it.)
 */
export type PendingClass = "marketing" | "status_update" | "transaction_record" | "conversation" | "action_required" | "security_account" | "unknown";

export function pendingClassOf(p: Pick<PendingDecision, "decision">): PendingClass {
  return (p.decision?.semantic?.intent as PendingClass | undefined) ?? "unknown";
}

export function pendingGroupKey(p: Pick<PendingDecision, "fromEmail" | "lane" | "decision">): string {
  return `${p.fromEmail.toLowerCase()}|${p.lane}|${pendingClassOf(p)}`;
}

/** Group open items; newest first so each group's head is the freshest example. */
export function groupPending<T extends Pick<PendingDecision, "fromEmail" | "lane" | "decision" | "receivedAt">>(items: T[]): { head: T; count: number }[] {
  const groups = new Map<string, { head: T; count: number }>();
  for (const p of [...items].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))) {
    const k = pendingGroupKey(p);
    const g = groups.get(k);
    if (g) g.count++; else groups.set(k, { head: p, count: 1 });
  }
  return [...groups.values()];
}

/** Every item in the same sender+lane+class group as `head` (head included). */
export function pendingGroupOf<T extends Pick<PendingDecision, "fromEmail" | "lane" | "decision">>(items: T[], head: Pick<PendingDecision, "fromEmail" | "lane" | "decision">): T[] {
  const k = pendingGroupKey(head);
  return items.filter((p) => pendingGroupKey(p) === k);
}
