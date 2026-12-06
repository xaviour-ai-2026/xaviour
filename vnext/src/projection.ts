/**
 * Client projections (Architecture v1, sections 21 and 22): what a canvas, a phone or a voice
 * client would read. No provider ids cross this boundary: evidence appears as opaque handles.
 * The canvas status is computed, never assumed. CLEAR requires every lease to be live, nothing
 * waiting to be processed, no Situation needing the user and nothing consequential the user should
 * know about; if any of these is unknown or false, the status says which.
 */
import { explainAttention } from "./attention.ts";
import { derive } from "./derive.ts";
import { marksOf, type Sys } from "./system.ts";
import type { Attention, CanvasStatus, Presence, Session, Source } from "./types.ts";

/** How a source is named to the user. */
export const SOURCE_LABEL: Record<Source, string> = { gmail: "Gmail", google_calendar: "Calendar", teams: "Teams", files: "Files", user: "You", executor: "Xaviour" };
/** A check time as the canvas says it elsewhere ("4 Oct, 21:48 UTC"); a source never read has no time to give. */
const checkedAt = (iso: string): string | null => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}, ${d.toISOString().slice(11, 16)} UTC`;
};

const PRESENCE_SOURCE: Partial<Record<Presence, Source>> = { Post: "gmail", Relay: "teams", Chrono: "google_calendar" };
type PresenceLevel = "dim" | "soft" | "bright" | "cannot_check";

export interface Canvas {
  status: CanvasStatus; message: string; needsYou: number; pendingEvents: number; inFlight: number; deferred: number;
  /** Consequential things to be aware of, with no decision asked for. Shown; they keep the canvas from CLEAR. */
  mustKnow: number;
  /** Every live Situation by its computed attention level (see src/attention.ts). */
  attention: Record<Attention, number>;
  sources: { source: Source; state: "current" | "not_current" | "reconnect"; asOf: string }[];
  situations: { id: string; title: string; kind: string; cause: string; attention: Attention; reason: string; urgency: string; importance: string; risk: string; asOf?: string }[];
  presences: Record<Presence, PresenceLevel>; quietWork: number;
}

export function canvas(sys: Sys, session: Session): Canvas {
  const mine = sys.store.all(session);
  // Every connected account is listed, including one that has never been read: absence is not freshness.
  const sources = sys.accounts.map((a) => {
    const l = sys.leases.get(a.accountId);
    return { source: a.source, state: l?.reauthRequired ? "reconnect" as const : sys.leases.isLive(a.accountId) ? "current" as const : "not_current" as const, asOf: l?.verifiedAt ?? "never" };
  });
  const due = (s: { state: string; deferredUntil?: string }) => s.state === "deferred" && Boolean(s.deferredUntil) && Date.parse(s.deferredUntil!) <= sys.clock.nowMs();
  // The level of each live Situation, computed now from its evidence and the clock, never read from the row.
  const levels = new Map(mine.filter((s) => s.state !== "merged").map((s) => [s.id, explainAttention(sys, s)]));
  const attention: Record<Attention, number> = { needs_you: 0, must_know: 0, not_fully_understood: 0, watching: 0, quiet: 0 };
  for (const l of levels.values()) attention[l.level]++;
  // What needs the user: every computed needs_you and not-understood level (a deferral that came due included). Work
  // in flight is counted separately and shows as CHECKING.
  const needs = mine.filter((s) => { const l = levels.get(s.id); return l !== undefined && (l.level === "needs_you" || (l.level === "not_fully_understood" && l.reason !== "IN_FLIGHT")); });
  const know = mine.filter((s) => levels.get(s.id)?.level === "must_know");
  const deferred = mine.filter((s) => s.state === "deferred" && !due(s)).length;
  // Work that is under way (being placed, executing, awaiting confirmation) is not quiet either.
  const inFlight = mine.filter((s) => s.state === "forming" || s.state === "acting" || s.state === "verifying").length;
  const pendingEvents = sys.log.pendingFor(session);
  const stale = sources.filter((s) => s.state !== "current");

  // Order matters: anything that makes "clear" untrustworthy outranks everything else.
  const status: CanvasStatus = sources.length === 0 || sources.some((s) => s.state === "reconnect") ? "DISCONNECTED"
    : stale.length ? "DEGRADED" : pendingEvents || inFlight ? "CHECKING" : needs.length ? "NEEDS_YOU" : know.length ? "MUST_KNOW" : "CLEAR";
  const names = stale.map((s) => SOURCE_LABEL[s.source]).join(", ");
  const since = stale[0] ? checkedAt(stale[0].asOf) : null;
  const message = status === "CLEAR" ? (deferred ? `Nothing needs you right now. ${deferred} set aside for later.` : "Nothing needs you.")
    : status === "NEEDS_YOU" ? `${needs.length} thing${needs.length === 1 ? "" : "s"} need${needs.length === 1 ? "s" : ""} you.${know.length ? ` ${know.length} more to know.` : ""}`
    : status === "MUST_KNOW" ? `Nothing needs a decision. ${know.length} thing${know.length === 1 ? "" : "s"} you should know.`
    : status === "CHECKING" ? (pendingEvents ? "Still reading what arrived." : "Finishing something you approved.")
    : status === "DEGRADED" ? (since ? `Could not check ${names} since ${since}.` : `Could not check ${names} yet.`)
    : sources.length === 0 ? "No source is connected." : `${names} needs reconnecting. Xaviour cannot see what is new there.`;

  const level = (p: Presence): PresenceLevel => {
    const src = PRESENCE_SOURCE[p];
    if (src && sources.some((s) => s.source === src && s.state !== "current")) return "cannot_check";
    if (needs.some((s) => s.presences.includes(p))) return "bright";
    return mine.some((s) => s.state === "prepared" && s.presences.includes(p)) ? "soft" : "dim";
  };
  const staleAsOf = stale[0]?.asOf;
  return {
    status, message, needsYou: needs.length, mustKnow: know.length, attention, pendingEvents, inFlight, deferred, sources,
    // What needs the user first, then what they should know. Each row says which, and why.
    situations: [...needs, ...know].map((s) => ({ id: s.id, title: s.title, kind: s.kind, cause: s.stateCause, attention: levels.get(s.id)!.level, reason: levels.get(s.id)!.reason, urgency: s.assessment.urgency, importance: s.assessment.importance, risk: s.assessment.risk, asOf: staleAsOf })),
    presences: { Post: level("Post"), Relay: level("Relay"), Chrono: level("Chrono"), Scribe: level("Scribe"), Circle: level("Circle") },
    quietWork: sys.receipts.length + mine.filter((s) => s.state === "resolved" && s.resolution === "resolved_elsewhere").length,
  };
}

/** One Situation as a client sees it: a narrative, what is open, opaque evidence handles and the current proposal. */
export function situationView(sys: Sys, session: Session, id: string) {
  if (!sys.store.has(id)) return null;
  const sit = sys.store.get(id);
  if (sit.tenantId !== session.tenantId || sit.userId !== session.userId) return null;
  const d = derive(sys.correlator, sys.items, sys.graph, id, marksOf(sys));
  const name = (partyId: string) => sys.graph.parties.get(partyId)?.display ?? "Someone";
  const p = sys.proposals.latest(id);
  const codes = p?.guardian.reasons.map((r) => r.code) ?? [];
  return {
    id: sit.id, title: sit.title, state: sit.state, cause: sit.stateCause, kind: sit.kind, boundary: sit.boundary,
    version: sit.version, contextVersion: sit.contextVersion, assessment: sit.assessment, understanding: sit.understanding,
    narrative: [
      ...d.asks.map((a) => `${name(a.from)} asked: ${a.what}. ${a.status === "partially_answered" ? `Already answered in part; still open: ${a.remaining.join(", ")}.` : `Status: ${a.status}.`}`),
      ...d.commitments.map((c) => `${name(c.owner)} committed: ${c.what}. Status: ${c.status}.`),
    ],
    asks: d.asks.map((a) => ({ id: a.id, from: name(a.from), status: a.status, remaining: a.remaining })),
    /** Things a model believes someone else settled. Each needs "confirm_resolved" or "still_open" from the user. */
    toConfirm: [...d.suggested.asks, ...d.suggested.commitments].map((x) => ({ id: x.id, what: x.what })),
    /** Messages that may need something (indicators seen, model silent). Settled by a reply, "confirm_resolved" or dismiss. */
    possibleAsks: d.possibleAsks.map((x) => ({ id: x.id, from: name(x.from), indicators: x.indicators, status: x.status })),
    /** Automated notices with a consequence, newest state last. Open ones are acknowledged by "confirm_resolved" or dismiss. */
    notices: d.notices.map((x) => ({ id: x.id, families: x.families, severity: x.severity, basis: x.basis, status: x.status, demand: x.demand })),
    /** Computed now, not read from the row: a deferral comes due by the clock alone. */
    attention: explainAttention(sys, sit).level, attentionReason: explainAttention(sys, sit).reason,
    facts: d.facts.map((f) => ({ id: f.id, text: f.text, value: f.value })),
    commitments: d.commitments.map((c) => ({ id: c.id, owner: name(c.owner), status: c.status })),
    evidence: d.events.map((e) => ({ handle: `ev:${e.id}`, eventId: e.id, source: e.source, title: e.meta.title, originClass: sys.graph.originClassOf(e), understood: sys.items.get(e.id)?.outcome === "ok" })),
    proposal: p && {
      id: p.id, version: p.version, status: p.status, intent: p.intent, contentHash: p.contentHash, origin: p.origin,
      guardian: { verdict: p.guardian.verdict, codes },
      /** What approving this also accepts: topics treated as already answered, per ask. Shown, never implied. */
      acceptsAsAnswered: Object.entries(p.acceptedTopics).filter(([, t]) => t.length).map(([itemId, topics]) => ({ itemId, topics })),
      /** False while a source is not current: the user can read it but it cannot be sent yet. */
      executableNow: p.status === "presented" && [p.action.accountId, ...p.citedEvidence.map((e) => e.provider.accountId)].every((a) => sys.leases.isLive(a)),
      body: sys.drafts.get(p), // served from the ephemeral store; null once it has expired
    },
  };
}
