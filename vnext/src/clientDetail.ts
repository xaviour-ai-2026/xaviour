/**
 * Situation detail, client projection v1: what a client shows when the user opens one card (progressive disclosure).
 * Same grounding rules as the card (src/clientProjection.ts): subject lines masked, closed-vocabulary evidence, opaque
 * handles, no provider id and no message body. The one piece of free text is a prepared draft, served from the
 * ephemeral draft store only here, only for a proposal still presented, and never in the list.
 * Derived "what" labels written by a model are left out in v1: topics and family codes say what is open instead.
 */
import { explainAttention } from "./attention.ts";
import { maskTitle, projectSituation, type SituationProjection } from "./clientProjection.ts";
import { senderOrg } from "./consequence.ts";
import { derive } from "./derive.ts";
import { readerOf } from "./evidence.ts";
import { marksOf, type Sys } from "./system.ts";
import { isAutomatedEvent, verifiedFromSelf } from "./trust.ts";
import type { Session, XEvent } from "./types.ts";

export interface SituationDetail {
  situation: SituationProjection;
  timeline: { handle: string; at: string; source: string; direction: "from_you" | "your_address_unproven" | "to_you"; from: string; title: string; read: "understood" | "not_understood" | "routine" }[];
  /** Body evidence as closed claims with their status. "CONFIRMED" means two independent readers agreed. */
  evidence: { handle: string; predicate: string; value: string; status: string; basis: string }[];
  verifiedState: { attentionLevel: string; reasonCode: string; nextMoveOwner: string; sourceState: string; asOf: string; verifiedUntil: string | null; now: string };
  /** What is open, as closed codes: who it is from or for, and the topics or notice families. */
  open: { kind: "ask" | "commitment" | "possible_ask" | "notice" | "waiting_on"; status: string; party: string; topics: string[] }[];
  people: { display: string; relationshipLabel: string; role: "you" | "sender" | "recipient" }[];
  calendar: { connected: boolean; events: { at: string; title: string }[] };
  /** The prepared reply and what it is bound to: who receives it and which message it answers (never a provider id). */
  prepared: { proposalId: string; proposalVersion: number; contextVersion: number; contentHash: string; intent: string; guardian: { verdict: string; codes: string[] }; executableNow: boolean; draft: string | null; acceptsAsAnswered: string[]; recipients: string[]; repliesTo: { from: string; at: string; title: string } } | null;
}

const SOURCE: Record<string, string> = { gmail: "Gmail", google_calendar: "Calendar", teams: "Teams", files: "Files" };
/** Predicates that describe who did something: a body cannot prove them, so they are not shown as facts. */
const HIDDEN = new Set(["read", "initiated_by_user", "authored_by_reader"]);

export function projectDetail(sys: Sys, session: Session, id: string): SituationDetail | null {
  const card = projectSituation(sys, session, id);
  if (!card) return null;
  const sit = sys.store.get(id);
  const self = sys.graph.selfId();
  const events = [...sys.correlator.eventsOf(id)].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  const display = (identity: string, e?: XEvent) => (e && isAutomatedEvent(sys.graph, e) ? senderOrg(identity) : sys.graph.resolve(identity).display);
  const name = (partyId: string) => (partyId === self ? "You" : sys.graph.parties.get(partyId)?.display ?? "Someone");
  const d = derive(sys.correlator, sys.items, sys.graph, id, marksOf(sys));
  const p = sys.proposals.latest(id);
  const presented = p && p.status === "presented" ? p : null;

  const people = new Map<string, SituationDetail["people"][number]>();
  for (const e of events.filter((x) => x.source !== "user")) {
    for (const who of [e.meta.author, ...e.meta.participants]) {
      const party = sys.graph.resolve(who);
      if (people.has(party.id)) continue;
      const cls = sys.graph.classOf(party.id);
      people.set(party.id, { display: party.id === self ? "You" : display(who, who === e.meta.author ? e : undefined), relationshipLabel: cls === "self" ? "You" : cls.replace(/_/g, " "), role: party.id === self ? "you" : who === e.meta.author ? "sender" : "recipient" });
    }
  }
  const { reason } = explainAttention(sys, sit);
  return {
    situation: card,
    timeline: events.filter((e) => e.source !== "user").map((e) => ({
      handle: `ev:${e.id}`, at: e.occurredAt, source: SOURCE[e.source] ?? e.source,
      direction: verifiedFromSelf(sys.graph, e) ? "from_you" : sys.graph.isSelf(e.meta.author) ? "your_address_unproven" : "to_you",
      from: sys.graph.isSelf(e.meta.author) ? "You" : display(e.meta.author, e), title: maskTitle(e.meta.title),
      read: isAutomatedEvent(sys.graph, e) ? "routine" : sys.items.get(e.id)?.outcome === "ok" ? "understood" : "not_understood",
    })),
    evidence: readerOf(sys).factsFor(sys, id).filter((f) => !HIDDEN.has(f.predicate)).map((f) => ({ handle: `ev:${f.eventId}`, predicate: f.predicate, value: f.value, status: f.status, basis: f.basis })),
    verifiedState: { attentionLevel: card.attentionLevel, reasonCode: reason, nextMoveOwner: card.nextMoveOwner, sourceState: card.freshness.sourceState, asOf: card.freshness.asOf, verifiedUntil: card.verifiedUntil, now: sys.clock.now() },
    open: [
      ...d.openForUser.asks.map((a) => ({ kind: "ask" as const, status: a.status, party: name(a.from), topics: a.remaining })),
      ...d.openForUser.commitments.map((c) => ({ kind: "commitment" as const, status: c.status, party: "You", topics: c.topics })),
      ...d.openForUser.possibleAsks.map((x) => ({ kind: "possible_ask" as const, status: x.status, party: name(x.from), topics: x.indicators })),
      ...d.openForUser.notices.map((n) => ({ kind: "notice" as const, status: n.status, party: display(sys.log.get(n.eventId).meta.author, sys.log.get(n.eventId)), topics: n.families })),
      ...d.waitingOnOthers.map((a) => ({ kind: "waiting_on" as const, status: a.status, party: name(a.to), topics: a.remaining })),
    ],
    people: [...people.values()].slice(0, 12),
    calendar: {
      connected: sys.accounts.some((a) => a.source === "google_calendar"),
      events: events.filter((e) => e.source === "google_calendar").map((e) => ({ at: e.meta.startsAt ?? e.occurredAt, title: maskTitle(e.meta.title) })),
    },
    prepared: presented && {
      ...card.preparedAction!, draft: sys.drafts.get(presented),
      acceptsAsAnswered: [...new Set(Object.values(presented.acceptedTopics).flat())],
      recipients: presented.action.to.map((a) => name(sys.graph.resolve(a).id)),
      repliesTo: { from: display(sys.log.get(presented.anchorEventId).meta.author, sys.log.get(presented.anchorEventId)), at: sys.log.get(presented.anchorEventId).occurredAt, title: maskTitle(sys.log.get(presented.anchorEventId).meta.title) },
    },
  };
}
