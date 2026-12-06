/**
 * Test fixtures for the vNext mobile projection: minimal, typed pipeline objects (decisions, review,
 * waiting, signals, tidy) with recognisable provider ids so tests can prove none of them leak.
 */
import type { Decision, ReviewItem, Signal, TidyJob, WaitingItem } from "@xaviour/core/schemas";
import type { Snapshot } from "../pipeline/store";
import type { MobileSituationsResponse } from "./situationsContract";
import type { HandledMetrics } from "../pipeline/handledMetrics";

export const handledNone: HandledMetrics = { knownRoutine: 41, handledCurrent: 0, verifiedHandled: 0, handledRecently: 0, restored: 0, restoredVerified: 0, unknown: 0, categories: [] };
export const handledSome: HandledMetrics = { knownRoutine: 41, handledCurrent: 23, verifiedHandled: 23, handledRecently: 23, restored: 2, restoredVerified: 2, unknown: 0, categories: [{ key: "promotions", count: 20 }, { key: "newsletters", count: 3 }] };

export const NOW = Date.parse("2026-10-05T09:00:00.000Z");
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const ref = (n: string) => ({ providerMessageId: `PROVMSG${n}`, providerConversationId: `PROVTHR${n}`, sender: `Sender ${n}`, receivedAt: iso(-3600_000) });
export const connected: MobileSituationsResponse["connection"] = { state: "connected", accountLabel: "me@example.com", reason: null };

export function decision(id: string, extra: Partial<Decision> = {}): Decision {
  return {
    decisionId: id, state: "pending", person: { personId: `p-${id}`, name: "Cedar Dental", role: "", initials: "CD" },
    urgency: "", kicker: "Reply needed", headline: `Headline ${id}`, narrative: "Thursday 08:40 is the only slot that works.", workSteps: [],
    recommendedAction: { title: "", buttonLabel: "", outcome: "" }, alternatives: [], nextUp: "", confidence: 80, reasons: [],
    evidenceExcerpt: "", sourceRef: ref(id), primary: { key: "resolved", label: "Mark handled", outcome: "Handled" }, ...extra,
  } as Decision;
}

export function review(id: string, extra: Partial<ReviewItem> = {}): ReviewItem {
  return {
    reviewId: id, state: "open", subject: "Nordwind Airlines · Your 26 Sep return", reason: "Two readings fit", question: `Question ${id}?`,
    narrative: "", confidence: 50, evidence: "Landed 3 h 15 m late.", recommendation: "Claim the €180 they owe you.",
    choices: [
      { key: "claim", label: "Send the claim", lead: "", detail: "" },
      { key: "voucher", label: "Take the voucher", lead: "More value", detail: "Only on Nordwind" },
      { key: "skip", label: "Not worth it", lead: "", detail: "" },
    ],
    sourceRef: ref(id), ...extra,
  } as ReviewItem;
}

export function waiting(id: string, extra: Partial<WaitingItem> = {}): WaitingItem {
  return {
    waitingId: id, direction: "owed_to_you", state: "watching", aging: "overdue", counterpart: { personId: `p-${id}`, name: "Jonas Weber", role: "", initials: "JW" },
    subject: "Proposal feedback", narrative: "He promised notes by Friday.", waitingSince: iso(-6 * 86400_000),
    nextStep: { at: iso(86400_000), description: "Tomorrow 11:00 if silent" }, draftedNudge: "Hi Jonas, any thoughts on the proposal?", sourceRef: ref(id), ...extra,
  } as WaitingItem;
}

const signalBase = (id: string) => ({ signalId: id, liveUntil: iso(5 * 60_000), title: `Title ${id}`, typeLabel: "Live", meta: "", alert: "none", icon: "", sourceRef: ref(id), createdAt: iso(-60_000), summary: `Summary ${id}` });
export const flight = (id: string, departsInMs: number): Signal => ({ ...signalBase(id), kind: "flight", carrier: "Iberia", flightNumber: "IB3170", route: "BCN–MAD", departsAt: iso(departsInMs), detail: "Gate B32", note: "", expiry: { at: iso(departsInMs), basis: "stated" } }) as Signal;
export const security = (id: string): Signal => ({ ...signalBase(id), kind: "security", event: "sign_in", service: "Google", detail: "Windows · Lisbon", note: "", expiry: { at: null, basis: "none" } }) as Signal;
export const otp = (id: string): Signal => ({ ...signalBase(id), kind: "otp", expiresAt: iso(120_000), note: "", sensitive: { kind: "code", label: "Sign-in code" }, expiry: { at: iso(120_000), basis: "policy" } }) as Signal;
export const renewal = (id: string): Signal => ({ ...signalBase(id), kind: "renewal", merchant: "Netflix", whatLabel: "Renews 12 Oct", detail: "", note: "", expiry: { at: iso(3600_000), basis: "stated" } }) as Signal;

export function snapshot(extra: Partial<Snapshot> = {}, phase: "cold" | "syncing" | "failed" | "ready" = "ready"): Snapshot {
  return {
    connected: true, user: {} as Snapshot["user"],
    summary: { dayLabel: "Monday", messagesUnderstood: 100, handledQuietly: 41, agentStatus: "", syncPhase: phase },
    decisions: [], waiting: [], review: [], corrections: [], people: [], activity: [],
    tidy: { itemsUnderstood: 0, safeToTidy: 0, items: [], categories: [], examples: [], recurring: [], protectedGroups: [], continuousTidy: false },
    signals: [], calendar: { dayLabel: "Monday", headline: "", summary: "", items: [], whyNote: "" } as unknown as Snapshot["calendar"],
    ...extra,
  };
}

export const completeJob = (id: string): TidyJob => ({ jobId: id, status: "complete", approved: 184, moved: 180, skipped: 4, review: 0, failed: 0, restored: 0, startedAt: iso(-60_000), completedAt: iso(-1000) });
