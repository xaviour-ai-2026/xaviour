/**
 * Situation content, computed on read from active evidence links (Architecture v1, sections 2 and 4.1).
 * Derived items are stored per event, so when a link moves in a merge or split, the asks, facts and
 * commitments it supports move with it. Nothing is hand-edited and no ask can be lost by regrouping.
 * This file also computes what the Scribe presence reports: which asks and commitments are still open.
 *
 * Closing rule (Phase 2.5): a model reading someone else's message as "this settles it" is only a
 * suggestion. An ask is closed by deterministic evidence that the user replied (their own message in
 * the conversation, or a verified send recorded for it) or by the user's explicit confirmation.
 */
import { demandOf, machineKeyOf } from "./consequence.ts";
import type { Correlator } from "./correlator.ts";
import { isInternal, verifiedFromSelf, type PartyGraph } from "./trust.ts";
import type { AnswerItem, AskItem, AskView, CommitmentItem, CommitmentView, DeadlineItem, DerivedItem, FactItem, Marks, NoticeItem, NoticeView, PossibleAskItem, PossibleAskView, RiskTagItem, Topic, XEvent } from "./types.ts";

/**
 * Items by owning event. `outcome` records whether the event was understood or could not be.
 * Provenance is mandatory: an item without a source event, a tenant or a named deriver is refused.
 */
export class ItemStore {
  private byEvent = new Map<string, { items: DerivedItem[]; outcome: "ok" | "cannot_decide"; revision: string }>();
  /** How many times understanding an event has failed. After a few, the model is not asked again. */
  readonly failures = new Map<string, number>();
  /** `transient`: the failure was the source being unreachable, which says nothing about the message itself. */
  set(eventId: string, revision: string, items: DerivedItem[], outcome: "ok" | "cannot_decide", transient = false): void {
    for (const i of items) if (i.eventId !== eventId || !i.tenantId || !i.derivedBy) throw new Error("derived item without provenance refused");
    this.byEvent.set(eventId, { items, outcome, revision });
    if (outcome === "cannot_decide" && !transient) this.failures.set(eventId, (this.failures.get(eventId) ?? 0) + 1);
  }
  get(eventId: string) { return this.byEvent.get(eventId); }
  all(): DerivedItem[] { return [...this.byEvent.values()].flatMap((v) => v.items); }
  /** Retention: derived items are removed together with the Situation that held their evidence. */
  deleteForEvents(eventIds: string[]): number { let n = 0; for (const id of eventIds) if (this.byEvent.delete(id)) n++; return n; }
  dump(): unknown { return [...this.byEvent.entries()]; }
}

/**
 * `sentCovered`: per item, the topics the user accepted as already covered when they approved a verified
 * send for it (from the send ledger). Topic by topic, never the whole item.
 */
/** `sameIncident`: later messages covered by the user's "It was me" for one incident (src/incident.ts), by event id. */
export type DeriveMarks = Marks & { sentCovered: Map<string, Set<Topic>>; unsolicited?: Set<string>; sameIncident?: Set<string> };
export const NO_MARKS: DeriveMarks = { confirmedResolved: new Set(), ignoredAnswers: new Set(), retractedFacts: new Set(), readByUser: new Set(), sentCovered: new Map() };

export interface Derived {
  events: XEvent[]; items: DerivedItem[];
  facts: FactItem[]; asks: AskView[]; commitments: CommitmentView[]; deadlines: DeadlineItem[]; tags: RiskTagItem[];
  /**
   * Asks addressed to the user that are not fully answered, the user's own unfulfilled commitments, and
   * possible asks (protected indicators seen, model silent) not yet settled by the user.
   */
  openForUser: { asks: AskView[]; commitments: CommitmentView[]; topics: Topic[]; possibleAsks: PossibleAskView[]; notices: NoticeView[] };
  possibleAsks: PossibleAskView[];
  /** Automated notices in time order, each with whether newer state replaced or settled it. */
  notices: NoticeView[];
  /** Items a model thinks someone else settled. They keep the Situation in front of the user until confirmed. */
  suggested: { asks: AskView[]; commitments: CommitmentView[] };
  /** Asks the user made of someone else that are still open. */
  waitingOnOthers: AskView[];
  /**
   * The user's open asks of someone who has not written since (recovery 2026-11-05): the user's latest word asked them
   * something, so the next move is theirs even when everything they asked of the user is answered.
   */
  askedBack: AskView[];
  /**
   * Items owed to the user's counterpart that the user handed back (V4 e2e, 26 Oct): a LATER message the user
   * provably wrote reached that person and asks them for something still open. The next move is theirs, so these
   * are not in `openForUser` (no reply to draft, not "needs you"); the user's own promises are never handed back.
   */
  handedBack: (AskView | CommitmentView | PossibleAskView)[];
  everOwed: boolean; answeredViaExecutor: boolean; partial: boolean;
}

export function derive(correlator: Correlator, itemStore: ItemStore, graph: PartyGraph, situationId: string, marks: DeriveMarks = NO_MARKS): Derived {
  const self = graph.selfId();
  const events = correlator.eventsOf(situationId);
  const at = new Map(events.map((e) => [e.id, e.occurredAt]));
  const understood = events.map((e) => itemStore.get(e.id));
  const items = understood.flatMap((u) => u?.items ?? []);
  const answers = items.filter((i): i is AnswerItem => i.kind === "answer");
  const byId = new Map(events.map((e) => [e.id, e]));
  // Did this message reach that person? The asker themself must be on it: something said in an internal chat, or
  // to a colleague of the asker, is not an answer to someone who never saw it (fifth review: organisation-level
  // reach let mail to a colleague close the asker's question).
  const reaches = (a: AnswerItem, partyId: string): boolean => { const e = byId.get(a.eventId); return e !== undefined && e.meta.participants.some((i) => graph.resolve(i).id === partyId); };
  // Answers that count for one item: later than it, not ones the user said do not settle it, and only if
  // they reached the person who is owed the answer.
  const answersFor = (itemId: string, eventId: string, owedTo: string) => answers.filter((a) =>
    (at.get(a.eventId) ?? "") > (at.get(eventId) ?? "") && !marks.ignoredAnswers.has(`${itemId}|${a.id}`) && reaches(a, owedTo));
  // Topic by topic: which topics are settled by something other than a model's reading of someone else's message?
  // The user's own reply to that person, or a topic the user accepted as covered when approving a verified send.
  const humanTopics = (itemId: string, relevant: AnswerItem[]) =>
    new Set<Topic>([...relevant.filter(byVerifiedSelf).flatMap((a) => a.topics), ...(marks.sentCovered.get(itemId) ?? [])]);
  // The user's own answer counts as theirs only when the message is provably theirs (see verifiedFromSelf).
  const byVerifiedSelf = (a: AnswerItem): boolean => { const e = byId.get(a.eventId); return a.by === self && e !== undefined && verifiedFromSelf(graph, e); };
  const humanBacked = (itemId: string, relevant: AnswerItem[], topics: Topic[]) => {
    const h = humanTopics(itemId, relevant);
    return marks.confirmedResolved.has(itemId) || topics.every((t) => h.has(t));
  };

  // The user's own later message on which this person is a recipient: the deterministic settlement for items that
  // carry no topic to match (a topic-less ask, a possible ask).
  const repliedTo = (eventId: string, partyId: string) => events.some((e) => e.id !== eventId && (at.get(e.id) ?? "") > (at.get(eventId) ?? "")
    && partyId !== self // nothing is settled by "replying to yourself": the user is on every message they send
    && e.type.startsWith("message.") && verifiedFromSelf(graph, e) && e.meta.participants.some((i) => graph.resolve(i).id === partyId));
  const asks: AskView[] = items.filter((i): i is AskItem => i.kind === "ask").map((ask) => {
    if (ask.from === self && ask.to === self) {
      // "From the user, to the user" only arises from a message that carried the user's address without proof. Every
      // message the user sends "reaches" themselves, so nothing but their explicit word may close it.
      return { ...ask, status: marks.confirmedResolved.has(ask.id) ? "answered_by_user" : "open", remaining: [...ask.topics] };
    }
    if (ask.topics.length === 0) {
      // No topic to answer topic by topic: only the user's reply to the asker or their explicit word closes it.
      const status = marks.confirmedResolved.has(ask.id) || repliedTo(ask.eventId, ask.from) ? "answered_by_user" : "open";
      return { ...ask, status, remaining: [] };
    }
    const relevant = answersFor(ask.id, ask.eventId, ask.from);
    const covered = new Set(relevant.flatMap((a) => a.topics));
    const remaining = ask.topics.filter((t) => !covered.has(t));
    const byUser = relevant.some((a) => byVerifiedSelf(a) && a.topics.some((t) => ask.topics.includes(t)));
    const status = remaining.length === ask.topics.length ? "open" : remaining.length > 0 ? "partially_answered"
      : !humanBacked(ask.id, relevant, ask.topics) ? "suggested_answered" : byUser ? "answered_by_user" : "answered_by_other";
    return { ...ask, status, remaining };
  });
  /**
   * Who a commitment is owed to, judged NOW from the message it came from (tenth review): not frozen at derivation,
   * so a later trusted class change counts, and never resolved by list order. When the owner wrote the message, or a
   * teammate relayed it, every external party on it is owed; otherwise the author is. A tie is kept, not broken.
   */
  const counterpartsOf = (c: CommitmentItem): string[] => owedToOf(graph, byId.get(c.eventId), c);
  const commitments: CommitmentView[] = items.filter((i): i is CommitmentItem => i.kind === "commitment").map((c) => {
    const owed = counterpartsOf(c);
    // No topic to fulfil topic by topic (eighth review: `every` over [] was vacuously true and a commitment the user
    // owed was born fulfilled). Like a topic-less ask: open until the user's message reached EVERY party owed, or their word.
    if (c.topics.length === 0) return { ...c, status: marks.confirmedResolved.has(c.id) || owed.every((p) => repliedTo(c.eventId, p)) ? "fulfilled" : "open" };
    // Topic-bearing: an answer counts only if it reached every party owed.
    const relevant = answersFor(c.id, c.eventId, owed[0]!).filter((a) => owed.every((p) => reaches(a, p)));
    const covered = new Set(relevant.flatMap((a) => a.topics));
    const status = !c.topics.every((t) => covered.has(t)) ? "open" : humanBacked(c.id, relevant, c.topics) ? "fulfilled" : "suggested_fulfilled";
    return { ...c, status };
  });

  // A possible ask is settled only by something deterministic: a later MESSAGE the user sent in which the asker
  // themself is a recipient, or the user's explicit word (confirm_resolved / dismiss). Not a calendar entry, not a
  // file, not mail to a colleague of the asker (fourth review): there is no content check here, so the reach rule
  // is the only gate and must be exact. A model's later silence never settles it.
  const possibleAsks: PossibleAskView[] = items.filter((i): i is PossibleAskItem => i.kind === "possible_ask").map((p) => {
    const status = marks.confirmedResolved.has(p.id) ? "confirmed_no_action" : repliedTo(p.eventId, p.from) ? "answered_by_user" : "open";
    return { ...p, status };
  });

  // Notices. A consequential notice is closed by the user and by nothing else. Later good news about the same
  // reference or billing account ("payment received") is only a SUGGESTION that it is settled: subject text is too
  // weak to close an obligation on (two reviews showed look-alike references, conditional wording and neighbouring
  // products all passing for good news). Deciding that one fact supersedes another is the job of the future
  // verified-state layer; here it stays in front of the user with the hint attached.
  const about = (eventId: string): string | null => { const e = byId.get(eventId); const k = e ? machineKeyOf(e.meta.author, e.meta.title) : null; return k && (k.kind === "ref" || k.kind === "billing" || k.kind === "about") ? k.key : null; };
  const noticeItems = items.filter((i): i is NoticeItem => i.kind === "notice").sort((x, y) => (at.get(x.eventId) ?? "").localeCompare(at.get(y.eventId) ?? ""));
  // Phase 3G: a registration (pending or approved) in the Situation makes its event reminder worth knowing; without one
  // the reminder is marketing and stays information.
  const registered = noticeItems.some((m) => m.families.includes("registration_pending") || m.resolves.includes("registration_pending"));
  const notices: NoticeView[] = noticeItems.map((n) => {
    const subject = about(n.eventId);
    const productOf = (eventId: string): string[] | null => { const e = byId.get(eventId); const k = e ? machineKeyOf(e.meta.author, e.meta.title) : null; return k?.kind === "billing" ? k.product ?? [] : null; };
    // "Acme Workspace" and "Acme Workspace Business Standard" are one product (a tier word only); "Acme Workspace Add-on"
    // and "Acme Cloud Email" are other products of the same vendor and never settle each other.
    const TIER = new Set(["business", "standard", "starter", "premium", "plus", "pro", "enterprise", "essentials", "basic", "plan", "subscription", "edition", "team", "individual"]);
    const sameProduct = (a: string[] | null, b: string[] | null) => {
      if (a === null || b === null || a.length === 0 || b.length === 0) return true;
      const [short, long] = a.length <= b.length ? [a, b] : [b, a];
      return short.every((w, i) => long[i] === w) && long.slice(short.length).every((w) => TIER.has(w));
    };
    const later = noticeItems.filter((m) => (at.get(m.eventId) ?? "") > (at.get(n.eventId) ?? "") && subject !== null && about(m.eventId) === subject && sameProduct(productOf(n.eventId), productOf(m.eventId)));
    const hinted = n.families.length > 0 && n.families.every((f) => later.some((m) => m.resolves.includes(f)));
    // Lifecycle (Phase 3G): the successor is the same sender's own later word about the SAME keyed thing. It supersedes
    // the notice unless a still later notice of the same family re-raises it (then the picture is conflicted and the
    // user is asked). Any body evidence that contradicts it is weighed in attention.ts, which can see the evidence.
    const resolvedAt = hinted ? later.filter((m) => n.families.some((f) => m.resolves.includes(f))).map((m) => at.get(m.eventId) ?? "").sort().at(-1)! : null;
    const reRaised = resolvedAt !== null && noticeItems.some((m) => m !== n && (at.get(m.eventId) ?? "") > resolvedAt && about(m.eventId) === subject && m.families.some((f) => n.families.includes(f)));
    const eventReminder = n.families.includes("event_reminder");
    const status = marks.confirmedResolved.has(n.id) || marks.sameIncident?.has(n.eventId) ? "acknowledged" : n.families.length === 0 || (eventReminder && !registered) ? "info"
      : hinted ? (reRaised ? "conflicted" : "superseded") : "open";
    // What the notice asks now. A hinted settlement keeps its demand: the header cannot prove the good news is about
    // the same thing, so the user is asked to confirm it, and a confirmation is a decision. The stored item holds none.
    const demand = status === "open" || status === "conflicted" ? demandOf(n.families) : "none";
    return { ...n, status, demand };
  });

  const waitingOnOthers = asks.filter((a) => a.from === self && a.status !== "answered_by_other" && a.status !== "answered_by_user");
  // Who owes the next action: an item is handed back when the user's later, provable message to every person it
  // concerns carries an open ask of them (a clarifying question, a request for feedback or delivery). A promise the
  // user stated themself, and a reply that neither answers nor asks, leave it with the user.
  const handedBackItem = (i: AskView | CommitmentView | PossibleAskView): boolean => {
    const source = byId.get(i.eventId);
    if (!source || verifiedFromSelf(graph, source)) return false;
    const who = i.kind === "commitment" ? owedToOf(graph, source, i) : [i.from];
    if (who.includes(self)) return false;
    return who.every((p) => waitingOnOthers.some((w) => {
      const e = byId.get(w.eventId);
      return e !== undefined && w.to === p && (at.get(w.eventId) ?? "") > (at.get(i.eventId) ?? "") && verifiedFromSelf(graph, e) && e.meta.participants.some((x) => graph.resolve(x).id === p);
    }));
  };
  // Audit fix 2 (broadcast guard, src/engagement.ts): a list mailing's call to action is not owed to anyone.
  const broadcast = (i: { eventId: string }) => marks.unsolicited?.has(i.eventId) ?? false;
  const owedAsks = asks.filter((a) => a.to === self && (a.status === "open" || a.status === "partially_answered") && !broadcast(a));
  const owedCommitments = commitments.filter((c) => c.owner === self && c.status === "open");
  const owedPossible = possibleAsks.filter((p) => p.to === self && p.status === "open" && !broadcast(p));
  const handedBack = [...owedAsks, ...owedCommitments, ...owedPossible].filter(handedBackItem);
  const back = new Set(handedBack.map((i) => i.id));
  const openAsks = owedAsks.filter((a) => !back.has(a.id));
  const openCommitments = owedCommitments.filter((c) => !back.has(c.id));
  const openPossible = owedPossible.filter((p) => !back.has(p.id));
  const topics = [...new Set([...openAsks.flatMap((a) => a.remaining), ...openCommitments.flatMap((c) => c.topics)])];
  return {
    events, items,
    facts: items.filter((i): i is FactItem => i.kind === "fact" && !marks.retractedFacts.has(i.id)),
    asks, commitments, possibleAsks, notices,
    deadlines: items.filter((i): i is DeadlineItem => i.kind === "deadline"),
    tags: items.filter((i): i is RiskTagItem => i.kind === "risk_tag"),
    openForUser: { asks: openAsks, commitments: openCommitments, topics, possibleAsks: openPossible, notices: notices.filter((n) => n.status === "open" || n.status === "conflicted") },
    suggested: { asks: asks.filter((a) => a.to === self && a.status === "suggested_answered"), commitments: commitments.filter((c) => c.owner === self && c.status === "suggested_fulfilled") },
    waitingOnOthers, handedBack,
    askedBack: waitingOnOthers.filter((w) => !events.some((e) => e.type.startsWith("message.") && (at.get(e.id) ?? "") > (at.get(w.eventId) ?? "") && graph.resolve(e.meta.author).id === w.to)),
    everOwed: asks.some((a) => a.to === self && !broadcast(a)) || commitments.some((c) => c.owner === self) || possibleAsks.some((p) => p.to === self && !broadcast(p)),
    answeredViaExecutor: answers.some((a) => a.viaExecutor),
    partial: understood.some((u) => !u || u.outcome === "cannot_decide"),
  };
}

/**
 * A promise the user stated in a message they provably wrote (V4 e2e, 26 Oct): it is theirs to keep by doing it, so
 * Xaviour never drafts another email for it. It stays open (and in front of the user) until fulfilled as before.
 */
export function statedByUser(correlator: Correlator, graph: PartyGraph, situationId: string, item: AskItem | CommitmentItem): boolean {
  if (item.kind !== "commitment" || item.owner !== graph.selfId()) return false;
  const source = correlator.eventsOf(situationId).find((e) => e.id === item.eventId);
  return source !== undefined && verifiedFromSelf(graph, source);
}

/**
 * Who a commitment is owed to, judged NOW from the message it came from (tenth review): not frozen at derivation,
 * so a later trusted class change counts, and never resolved by list order. When the owner wrote the message, or a
 * teammate relayed it, every external party on it is owed; otherwise the author is. A tie is kept, not broken.
 */
export function owedToOf(graph: PartyGraph, e: XEvent | undefined, c: CommitmentItem): string[] {
  if (!e) return [c.counterpart];
  const author = graph.resolve(e.meta.author).id;
  const parties = [...new Set(e.meta.participants.map((i) => graph.resolve(i).id))].filter((p) => p !== c.owner);
  const external = parties.filter((p) => !isInternal(graph.classOf(p)));
  if (c.owner === author || isInternal(graph.classOf(author))) return external.length ? external : parties.length ? parties : [c.counterpart];
  return [author];
}
