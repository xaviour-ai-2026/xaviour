/**
 * ACTIONABLE lifecycle — past-due / action-required / expiry notices grouped
 * into families and tracked through user-driven states.
 *
 * Family key (conservative, deterministic): sender mailbox + action family +
 * resource token (account/API key/invoice no./deadline when identifiable).
 * Two notices with a different resource, or an unresolvable resource on
 * either side when the other has one, are NEVER merged — doubt = separate.
 * Newest message is primary; older ones are kept as context.
 *
 * States: needs_action · waiting · resolved · snoozed · ignored. Only the
 * user changes state; every change is recorded in the experience ledger.
 * Nothing here touches Gmail or the outside world.
 * Phase 2: state persistence flows through an injected DomainStore
 * (StateStore.actionables); the experience ledger is the injected per-user
 * LedgerLog — no module-global file IO remains.
 */
import { createHash } from "node:crypto";
import type { ReviewItem } from "@xaviour/core/schemas";
import type { DomainStore } from "../state/stateStore";
import type { MessageMetadata } from "../google/gmail";
import { ACTIONABLE_RE } from "./decision";
import type { LedgerLog } from "./ledger";
import { tr } from "../i18n/context";

export type ActionableState = "needs_action" | "waiting" | "resolved" | "snoozed" | "ignored";

/**
 * Stable, UNIQUE id for a family's Today/Review card. A hash of the full key —
 * the former 40-char base64 prefix collided for two families from the same
 * sender (e.g. Microsoft past-due invoice vs. card declined), so acting on one
 * card mutated the other family's state (found in UAT 2026-08-18).
 */
export function actionableDecisionId(familyKey: string): string {
  return `act-${createHash("sha1").update(familyKey).digest("base64url").slice(0, 22)}`;
}

export interface StateRecord {
  familyKey: string;
  state: ActionableState;
  changedAt: string;
  snoozedUntil?: string;
  history: { state: ActionableState; at: string }[];
}

export interface ActionableFamily {
  familyKey: string;
  fromEmail: string;
  sender: string;
  actionFamily: string; // e.g. "past_due_invoice"
  resource: string; // e.g. "api key ai-tutor", "invoice #123", "account alex hartley", or "" (none identifiable)
  primary: MessageMetadata;
  context: MessageMetadata[]; // older reminders, newest first
  state: ActionableState;
  snoozedUntil?: string;
  deadline?: string; // free-text deadline captured from the primary subject
  /** Lifecycle memory: prior user-driven states (oldest first) and when the current one was set. Drives contextual actions. */
  history: { state: ActionableState; at: string }[];
  changedAt?: string;
  /** Set when a newer notice reopened a family the user had marked waiting/resolved. */
  reopenedFrom?: ActionableState;
}

/**
 * Per-user lifecycle-state handle over the injected store. env.ts loads the
 * persisted record map once; saves are write-behind through a serialized queue.
 */
export class ActionableStates {
  private q: Promise<void> = Promise.resolve();
  private store: DomainStore<Record<string, StateRecord>>;
  private states: Record<string, StateRecord>;
  constructor(store: DomainStore<Record<string, StateRecord>>, states: Record<string, StateRecord>) {
    this.store = store;
    this.states = states;
  }

  private persist(): void {
    const snapshot = { ...this.states };
    this.q = this.q.then(() => this.store.save(snapshot)).catch((err) => console.error("actionable-states save failed:", err));
  }
  flush(): Promise<void> { return this.q; }

  get(familyKey: string): StateRecord | undefined { return this.states[familyKey]; }

  /** User-driven state change. Recorded in the injected experience ledger. */
  setState(ledger: LedgerLog, familyKey: string, state: ActionableState, primaryMessageId: string, snoozeDays = 3): StateRecord {
    const now = new Date().toISOString();
    const rec: StateRecord = this.states[familyKey] ?? { familyKey, state: "needs_action", changedAt: now, history: [] };
    rec.history.push({ state: rec.state, at: rec.changedAt });
    rec.state = state;
    rec.changedAt = now;
    rec.snoozedUntil = state === "snoozed" ? new Date(Date.now() + snoozeDays * 864e5).toISOString() : undefined;
    this.states[familyKey] = rec;
    this.persist();
    ledger.recordUserResponse(primaryMessageId, "actionable", `state → ${state}${rec.snoozedUntil ? ` until ${rec.snoozedUntil.slice(0, 10)}` : ""}`);
    return rec;
  }
}

/** Coarse action family from the subject. Order matters (most specific first). */
const FAMILIES: { name: string; re: RegExp }[] = [
  { name: "past_due_invoice", re: /\b(past due|overdue|unpaid)\b.*\b(invoice|bill|payment)\b|\b(invoice|bill|payment)\b.*\b(past due|overdue|unpaid)\b/i },
  { name: "payment_failed", re: /\b(payment (failed|declined|unsuccessful)|card (was )?declined)\b/i },
  { name: "billing_update_required", re: /\b(update your (payment|billing|card)|billing (info|information|details))\b/i },
  { name: "account_deletion", re: /\b(will be deleted|account (closure|deletion)|back up\b|deleted on)/i },
  { name: "credential_expiry", re: /\b(api key|token|certificate|password)\b.*\b(expir|renew)/i },
  { name: "service_suspension", re: /\b(will be (suspended|interrupted|cancelled)|suspension|interruption)\b/i },
  { name: "deadline_generic", re: /\b(due (in \d+ days?|today|tomorrow)|due to be paid|balance .{0,30}due|final (notice|reminder)|\d+ days? left)\b/i },
  { name: "action_required_generic", re: /\baction required\b/i },
];

/** Resource token: the thing the notice is about, if it can be read off the subject. */
function resourceOf(subject: string): string {
  const s = subject;
  const key = s.match(/\b(?:api key|key|token)\s*[“"']([^”"']+)[”"']/i);
  if (key?.[1]) return `key:${key[1].toLowerCase()}`;
  const inv = s.match(/\b(?:invoice|bill|order)\s*#?\s*([A-Z]{0,2}\d{5,})\b/i);
  if (inv?.[1]) return `invoice:${inv[1].toLowerCase()}`;
  const acct = s.match(/\b(?:account|back up)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/);
  if (acct?.[1]) return `account:${acct[1].toLowerCase()}`;
  const booking = s.match(/\b(?:booking|reservation)\s*(?:ref(?:erence)?|#|no\.?)?\s*:?\s*([A-Z0-9]{5,8})\b/);
  if (booking?.[1]) return `booking:${booking[1].toLowerCase()}`;
  const named = s.match(/\b(?:for|of)\s+([A-Z][A-Za-z0-9 ]{2,30}?)\s+(?:will|is|has|expires|before)\b/);
  if (named?.[1]) return `named:${named[1].trim().toLowerCase()}`;
  return "";
}

function deadlineOf(subject: string): string | undefined {
  const m = subject.match(/\b(by|before|until|on)\s+([A-Z][a-z]+ \d{1,2}(?:, \d{4})?(?: at [\d:apm ]+)?|\d{1,2}\/\d{1,2}\/\d{2,4}|tomorrow|today)\b/i)
    ?? subject.match(/\b(\d+ days? left|expires? (tomorrow|today|in \d+ days?))\b/i);
  return m?.[0];
}

/**
 * Effective lifecycle state (pure). Snooze auto-expires back to needs_action.
 * "waiting"/"resolved" REOPEN when a notice newer than the user's last decision
 * arrives (they chased again); "ignored" stays hidden as promised. Reopen is
 * computed, never written — the record keeps the user's decision.
 */
export function effectiveState(st: { state: ActionableState; changedAt: string; snoozedUntil?: string } | undefined, primaryReceivedAt: string, now = Date.now()): { state: ActionableState; reopened: boolean } {
  if (!st) return { state: "needs_action", reopened: false };
  const reopened = (st.state === "waiting" || st.state === "resolved") && Date.parse(primaryReceivedAt) > Date.parse(st.changedAt);
  const snoozeOver = st.state === "snoozed" && !!st.snoozedUntil && Date.parse(st.snoozedUntil) < now;
  return { state: reopened || snoozeOver ? "needs_action" : st.state, reopened };
}

export function familyOf(m: MessageMetadata): { actionFamily: string; resource: string } | null {
  if (!ACTIONABLE_RE.test(m.subject) && !FAMILIES.some((f) => f.re.test(m.subject))) return null;
  const fam = FAMILIES.find((f) => f.re.test(m.subject))?.name ?? "action_required_generic";
  return { actionFamily: fam, resource: resourceOf(m.subject) };
}

/**
 * Group actionable messages into families. Conservative: same mailbox AND
 * same action family AND same resource token. A message with no resource
 * token only merges with others that ALSO have none (never absorbs a
 * resource-specific notice); different tokens never merge.
 */
export function buildActionables(messages: MessageMetadata[], states: ActionableStates, ledger: LedgerLog): ActionableFamily[] {
  const groups = new Map<string, MessageMetadata[]>();
  const meta = new Map<string, { actionFamily: string; resource: string }>();
  const normSubject = (subj: string) =>
    subj.toLowerCase().replace(/^\s*(\[?(final |last |second |2nd |friendly )?(reminder|notice|action required)\]?[:\s-]*)+/i, "").replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
  for (const m of messages) {
    const f = familyOf(m);
    if (!f) continue;
    // No identifiable resource → merge ONLY with notices whose normalized
    // subject is identical (reminder prefixes/digits stripped). Doubt = separate.
    const key = `${m.fromEmail}|${f.actionFamily}|${f.resource || "subj:" + normSubject(m.subject)}`;
    groups.set(key, [...(groups.get(key) ?? []), m]);
    meta.set(key, f);
  }
  const out: ActionableFamily[] = [];
  for (const [key, msgs] of groups) {
    const sorted = [...msgs].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
    const primary = sorted[0]!;
    const st = states.get(key);
    const { state, reopened } = effectiveState(st, primary.receivedAt);
    // Ledger: the family itself is a recommendation ("needs action") — record
    // once per primary message so later state changes attach to it.
    ledger.recordRecommendation({
      messageId: primary.id, threadId: primary.threadId, family: primary.fromEmail, subject: primary.subject,
      proposedAction: "actionable", confidence: "actionable",
      signals: [{ name: "actionable_family", weight: -1, detail: `${meta.get(key)!.actionFamily}${meta.get(key)!.resource ? " · " + meta.get(key)!.resource : ""} · ${sorted.length} notice(s)` }],
    });
    out.push({
      familyKey: key,
      fromEmail: primary.fromEmail,
      sender: primary.fromName,
      actionFamily: meta.get(key)!.actionFamily,
      resource: meta.get(key)!.resource,
      primary,
      context: sorted.slice(1),
      state,
      snoozedUntil: st?.snoozedUntil,
      deadline: deadlineOf(primary.subject),
      history: st?.history ?? [],
      changedAt: st?.changedAt,
      reopenedFrom: reopened && st ? st.state : undefined,
    });
  }
  return out.sort((a, b) => b.primary.receivedAt.localeCompare(a.primary.receivedAt));
}

/** Render as a Review card (existing contract, no UI change). */
export function toReviewItem(f: ActionableFamily): ReviewItem {
  const t = tr().engine.actionables;
  const ctxLine =
    f.context.length > 0
      ? t.earlierReminders(f.context.length, f.context.map((c) => c.receivedAt.slice(5, 10)).join(", "))
      : "";
  const ageDays = Math.floor((Date.now() - Date.parse(f.primary.receivedAt)) / 864e5);
  return {
    reviewId: actionableDecisionId(f.familyKey),
    state: "open",
    subject: `${f.sender} · ${f.primary.subject}`,
    reason: `${(t.familyLabel as Record<string, string>)[f.actionFamily] ?? t.fallbackLabel}${f.resource ? ` · ${f.resource.replace(/^\w+:/, "")}` : ""}${f.deadline ? ` · ${f.deadline}` : ""}`,
    question: t.question,
    narrative: t.narrative(ageDays, ctxLine, (t.stateName as Record<string, string>)[f.state] ?? f.state.replace("_", " ")),
    confidence: 100,
    evidence: t.evidence(f.fromEmail),
    choices: [
      { key: "waiting", ...t.choices.waiting },
      { key: "resolved", ...t.choices.resolved },
      { key: "snoozed", ...t.choices.snoozed },
      { key: "ignored", ...t.choices.ignored },
    ],
    sourceRef: {
      providerMessageId: f.primary.id,
      providerConversationId: f.primary.threadId,
      sender: f.primary.fromEmail,
      receivedAt: f.primary.receivedAt,
    },
  };
}
