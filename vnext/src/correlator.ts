/**
 * Correlator (Architecture v1, section 4): decides which Situation an event belongs to.
 * Deterministic and conservative. Every decision is a stored EvidenceLink that can be retracted,
 * every merge is a MergeRecord that can be replayed backwards, and every user split leaves a
 * cannot-link constraint so the correction is not undone by the next event.
 * Tiers: T1 hard keys link automatically; T2 needs a shared reference token plus overlapping
 * people; anything weaker creates a separate Situation with a soft relatedTo edge.
 */
import { classifyAutomated, familyGroupOf, machineKey, machineKeyOf, namesReference, referencesOf, senderOrg } from "./consequence.ts";
import { orgOf } from "./engagement.ts";
import type { EventLog } from "./eventLog.ts";
import type { SituationStore } from "./situationStore.ts";
import { isAutomatedEvent, type PartyGraph } from "./trust.ts";
import type { EvidenceLink, LinkDecision, MergeRecord, Session, Tier, XEvent } from "./types.ts";
import type { Clock, Ids } from "./util.ts";

const VERSION = "correlator@1";
const containerKey = (e: XEvent) => `${e.source}|${e.providerRef.accountId}|${e.providerRef.containerId}`;
const FAMILY_WINDOW_MS = 7 * 24 * 3_600_000;
/** A subject-less burst from one person: messages this close together are one matter (audit 2026-10-31). */
const BURST_WINDOW_MS = 3 * 3_600_000;
const isBlankSubject = (title: string | undefined): boolean => (title ?? "").replace(/^\s*((re|fwd?|aw)\s*:\s*)*/i, "").replace(/^\(no subject\)$/i, "").trim() === "";
const sameSet = (a: Set<string>, b: Set<string>): boolean => a.size === b.size && [...a].every((x) => b.has(x));
/** Phase 3G: "<org>|group:<family group>" for a consequential notice, or null. */
const groupKey = (e: XEvent): string | null => {
  if (namesReference(e.meta.title)) return null; // its own reference names its own loop
  if (machineKeyOf(e.meta.author, e.meta.title)?.kind === "billing") return null; // a product's billing state is its own loop
  const v = classifyAutomated(e.meta.title); const g = v.cls === "AUTOMATED_CONSEQUENTIAL" ? familyGroupOf(v.families) : null;
  return g ? `${senderOrg(e.meta.author)}|group:${g}` : null;
};
const STOP = new Set(["with", "from", "about", "your", "this", "that", "review", "update", "question"]);
const words = (t: string) => new Set(t.toLowerCase().replace(/^re:\s*/, "").split(/[^a-z]+/).filter((w) => w.length > 3 && !STOP.has(w)));
/**
 * What `keys` reads of an event that depends on the event alone (author and title through a dozen regexes). The log
 * hands out one immutable object per event, so this is computed once per event instead of once per (event, linked
 * event, candidate Situation): on a 25 Oct profile these three were 60% of a cold rebuild.
 */
interface EventFeatures { machineKey: string | null; groupKey: string | null; words: Set<string>; refs: Set<string>; container: string }
const FEATURES = new WeakMap<XEvent, EventFeatures>();
const featuresOf = (e: XEvent): EventFeatures => {
  let f = FEATURES.get(e);
  if (!f) { f = { machineKey: machineKey(e.meta.author, e.meta.title), groupKey: groupKey(e), words: words(e.meta.title), refs: new Set(referencesOf(e.meta.title ?? "")), container: containerKey(e) }; FEATURES.set(e, f); }
  return f;
};

interface Keys { t1: string[]; t2: string[]; t3: string[] }

export class Correlator {
  readonly links: EvidenceLink[] = [];
  readonly merges: MergeRecord[] = [];
  /** "container|situation" pairs the user separated. */
  readonly cannotLink = new Set<string>();
  /** Resolves the echo of one of our own sends to the Situation holding the message it answered. Set by the system. */
  echoTarget: ((objectId: string) => string | undefined) | null = null;
  /**
   * Reconciliation (2026-11-12), off unless the system turns it on: mail that names the same explicit reference and
   * involves the same organisation is one matter, across threads and whether a person or a machine wrote it. Without
   * this, a reply sent under a case number in a new thread starts a second Situation and the first looks unanswered.
   */
  referenceLinks = false;
  private seq = 0;
  private readonly log: EventLog;
  private readonly store: SituationStore;
  private readonly graph: PartyGraph;
  private readonly ids: Ids;
  private readonly clock: Clock;
  constructor(log: EventLog, store: SituationStore, graph: PartyGraph, ids: Ids, clock: Clock) {
    this.log = log; this.store = store; this.graph = graph; this.ids = ids; this.clock = clock;
  }

  /**
   * Indexes over `links` (the source of truth), rebuilt lazily after any mutation. Before this (2026-10-25) every
   * `eventsOf` and `situationOf` scanned the whole link list, and `correlate` calls `eventsOf` once per candidate
   * Situation per event: a cold rebuild of ~430 events / ~340 Situations took ~12 s in production. The index makes
   * each lookup proportional to the Situation's own links.
   */
  private dirty = true;
  private byEvent = new Map<string, EvidenceLink>();
  private bySituation = new Map<string, EvidenceLink[]>();
  private reindex(): void {
    if (!this.dirty) return;
    this.byEvent.clear(); this.bySituation.clear();
    for (const l of this.links) {
      if (l.status !== "active") continue;
      this.byEvent.set(l.eventId, l);
      const arr = this.bySituation.get(l.situationId); if (arr) arr.push(l); else this.bySituation.set(l.situationId, [l]);
    }
    this.dirty = false;
  }
  activeLinks(situationId: string): EvidenceLink[] { this.reindex(); return [...(this.bySituation.get(situationId) ?? [])]; }
  eventsOf(situationId: string): XEvent[] {
    return this.activeLinks(situationId).map((l) => this.log.get(l.eventId)).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  }
  situationOf(eventId: string): string | undefined { this.reindex(); return this.byEvent.get(eventId)?.situationId; }

  /* XAV-71 (release 104): who is on a message (its participants' parties, the user's own left out) was recomputed for
     every earlier message on every new one (O(n²), ~4.5 s of a production rebuild). Kept per message while neither the
     graph's stable revision (an address re-pointed, an identity attached) nor the user's own party changes; a first-seen
     stranger or a class claim changes neither. */
  private readonly perEventCache = new Map<string, { rev: number; self: string; people: Set<string> }>();
  private perEvent(e: XEvent): { people: Set<string> } {
    const self = this.graph.selfId(), hit = this.perEventCache.get(e.id);
    if (hit && hit.rev === this.graph.stableRevision && hit.self === self) return hit;
    const people = new Set(e.meta.participants.map((i) => this.graph.resolve(i).id).filter((p) => p !== self));
    const v = { rev: this.graph.stableRevision, self, people };   // read after resolve: a re-point it caused counts
    this.perEventCache.set(e.id, v);
    return v;
  }

  /* Whether a message is machine mail (trust.isAutomatedEvent) depends on its fixed fields, its author's party and that
     party's class: kept per message while the graph's stable revision, the author's party and its class counter hold. */
  private readonly autoCache = new Map<string, { rev: number; party: string; classRev: number; automated: boolean }>();
  private automatedOf(e: XEvent): boolean {
    const party = this.graph.resolve(e.meta.author).id, rev = this.graph.stableRevision, classRev = this.graph.classRevision(party);
    const hit = this.autoCache.get(e.id);
    if (hit && hit.rev === rev && hit.party === party && hit.classRev === classRev) return hit.automated;
    const automated = isAutomatedEvent(this.graph, e);
    this.autoCache.set(e.id, { rev, party, classRev, automated });
    return automated;
  }

  /* XAV-71 (release 104): a feature index over every linked message. keys() can only find something between two
     messages that share one of these: the conversation, a machine or family key, a cited or replied-to object, a
     token, a participant's party, a reference, or a topic word (two are needed; one is the minimum to look for). A
     Situation none of whose messages shares any of them gives no key at all, so skipping it changes nothing. Before
     this every message was compared with every message of every Situation (O(n²), ~3.8 s of a production rebuild). */
  private readonly featureIndex = new Map<string, Set<string>>();
  private readonly indexed = new Set<string>();
  private indexEvent(e: XEvent | undefined): void {
    if (!e || this.indexed.has(e.id)) return;
    this.indexed.add(e.id);
    const f = featuresOf(e), put = (k: string) => { let ids = this.featureIndex.get(k); if (!ids) this.featureIndex.set(k, (ids = new Set())); ids.add(e.id); };
    put(`c:${containerKey(e)}`);
    if (f.machineKey) put(`mk:${f.machineKey}`);
    if (f.groupKey) put(`fg:${f.groupKey}`);
    put(`o:${e.providerRef.objectId}`);
    for (const l of e.meta.links) put(`l:${l}`);
    for (const t of e.meta.tokens) put(`t:${t}`);
    for (const p of e.meta.participants) put(`i:${p.trim().toLowerCase()}`);
    for (const r of f.refs) put(`r:${r}`);
    for (const w of f.words) put(`w:${w}`);
  }
  /** The Situations whose active messages share at least one feature with this message (see above). */
  private candidatesFor(event: XEvent): Set<string> {
    const f = featuresOf(event), hits = new Set<string>();
    const take = (k: string) => { const ids = this.featureIndex.get(k); if (ids) for (const id of ids) hits.add(id); };
    take(`c:${containerKey(event)}`);
    if (f.machineKey) take(`mk:${f.machineKey}`);
    if (f.groupKey) take(`fg:${f.groupKey}`);
    if (event.meta.replyTo) take(`o:${event.meta.replyTo}`);                 // reply_reference
    take(`l:${event.providerRef.objectId}`);                                   // object_cited: another cites this one
    for (const l of event.meta.links) take(`o:${l}`);                          // object_cited: this one cites another
    for (const t of event.meta.tokens) take(`t:${t}`);
    // participant_overlap / person_burst: a party of this message's people that one of the other's addresses resolves to.
    for (const p of this.perEvent(event).people) for (const i of this.graph.identitiesOf(p)) take(`i:${i}`);
    for (const r of f.refs) take(`r:${r}`);
    for (const w of f.words) take(`w:${w}`);
    const out = new Set<string>();
    for (const id of hits) { const sid = this.situationOf(id); if (sid) out.add(sid); }
    return out;
  }

  /** Which keys does this event share with a set of already-linked events? */
  private keys(event: XEvent, linked: XEvent[]): Keys {
    const k: Keys = { t1: [], t2: [], t3: [] };
    const people = (e: XEvent) => this.perEvent(e).people;
    const mine = people(event);
    // The outside organisations on a message: who the reference belongs to. Never a shared mail provider (two people at
    // gmail.com are not one organisation) and never the user's own organisation (a colleague in copy links nothing).
    let own: Set<string> | null = null;
    const orgs = (e: XEvent) => {
      // Safety review 2026-11-12: the user's organisations are those of EVERY address known to be theirs, not only
      // of an own address present on this message. Mail to a team address at their company, or to a confirmed alias at
      // another domain, used to count that domain as "outside" and could join two unrelated senders through it.
      own ??= new Set(this.graph.selfIdentities().map((i) => senderOrg(i)));
      return new Set(e.meta.participants.filter((i) => !this.graph.isSelf(i)).map((i) => orgOf(i)).filter((o): o is string => o !== null && !own!.has(o)));
    };
    const me = featuresOf(event);
    // Overnight audit 2026-11-12: only an event that names a reference can join on one, so only then are organisations read.
    const myOrgs = this.referenceLinks && me.refs.size ? orgs(event) : null;
    // Repetitive machine events: the same deterministic key from an automated sender is the same real-world thing.
    const automated = (e: XEvent) => this.automatedOf(e);   // read lazily, in the same order as before (review of 104)
    const myKey = automated(event) ? me.machineKey : null;
    const myGroup = automated(event) ? me.groupKey : null;
    for (const other of linked) {
      const of = featuresOf(other);
      if (myKey && automated(other) && of.machineKey === myKey) k.t1.push("machine_key");
      // Phase 3G: one real-world loop from one sender (billing, security, platform, cost), within a week of each other.
      if (myGroup && automated(other) && of.groupKey === myGroup && Math.abs(Date.parse(other.occurredAt) - Date.parse(event.occurredAt)) <= FAMILY_WINDOW_MS) k.t1.push("family_group");
      if (featuresOf(other).container === me.container) k.t1.push("same_container");   // containerKey, kept per message (XAV-71)
      if (event.meta.replyTo && event.meta.replyTo === other.providerRef.objectId) k.t1.push("reply_reference");
      if (other.meta.links.includes(event.providerRef.objectId) || event.meta.links.includes(other.providerRef.objectId)) k.t1.push("object_cited");
      for (const t of event.meta.tokens) if (other.meta.tokens.includes(t)) k.t2.push(`shared_token:${t}`);
      if ([...people(other)].some((p) => mine.has(p))) k.t2.push("participant_overlap");
      // The same explicit reference AND the same organisation: a number alone, or the same number at another company, never links.
      if (myOrgs && [...me.refs].some((r) => of.refs.has(r)) && [...orgs(other)].some((o) => myOrgs.has(o))) for (const r of me.refs) if (of.refs.has(r)) k.t2.push(`shared_reference:${r}`);
      // Audit 2026-10-31: one person writing in bursts with no subject starts a new Gmail thread per message, and nothing
      // else links them (no token, no topic words). Same single human counterpart, both subject-less, within 3 h → one matter.
      if (!automated(event) && !automated(other) && mine.size === 1 && sameSet(people(other), mine) && isBlankSubject(event.meta.title) && isBlankSubject(other.meta.title)
        && Math.abs(Date.parse(other.occurredAt) - Date.parse(event.occurredAt)) <= BURST_WINDOW_MS) k.t2.push("person_burst");
      let shared = 0;
      for (const w of me.words) if (of.words.has(w) && ++shared >= 2) break;
      if (shared >= 2) k.t3.push("topic_words");
    }
    return { t1: [...new Set(k.t1)], t2: [...new Set(k.t2)], t3: [...new Set(k.t3)] };
  }
  private score(k: Keys): number { return k.t1.length * 3 + k.t2.length * 2 + k.t3.length; }

  private addLink(situationId: string, eventId: string, tier: Tier, basis: string[], confidence: number, createdBy: string): EvidenceLink {
    const link: EvidenceLink = { id: this.ids.next("link"), seq: ++this.seq, situationId, eventId, tier, basis, confidence, createdBy, createdAt: this.clock.now(), status: "active" };
    this.links.push(link); this.dirty = true;
    this.indexEvent(this.log.get(eventId));
    this.store.bumpContext(situationId);
    return link;
  }

  /** Place one event. When unsure, do not merge: create a new Situation and note what it resembles. */
  correlate(event: XEvent, session: Session): LinkDecision {
    // The echo of our own send is certain: it goes where the answered message is, whatever the user split since.
    const echo = this.echoTarget?.(event.providerRef.objectId);
    if (echo) return { kind: "linked", situationId: echo, link: this.addLink(echo, event.id, "T1", ["execution_echo"], 1, VERSION) };
    const { machineKey: eventKey, groupKey: eventGroup } = featuresOf(event);
    const container = containerKey(event);
    // XAV-71 (release 104): with nothing marked "cannot link" (the usual case) no key strings are built per Situation.
    const none = this.cannotLink.size === 0;
    const open = this.store.scan(session).filter((s) => s.state !== "merged" && (none || (!this.cannotLink.has(`${container}|${s.id}`) && !(eventKey && this.cannotLink.has(`mk:${eventKey}|${s.id}`)) && !(eventGroup && this.cannotLink.has(`fg:${eventGroup}|${s.id}`)))));
    // XAV-71 (release 104): only Situations holding a message that shares at least one feature with this one can give a
    // key (see candidatesFor); the others are skipped, in the same order as before. This message's people and author
    // are resolved first, exactly where keys() resolved them, so parties are created in the same order.
    let candidates = open;
    if (open.length) { this.perEvent(event); this.automatedOf(event); const near = this.candidatesFor(event); candidates = open.filter((s) => near.has(s.id)); }
    let best: { id: string; tier: Tier; keys: Keys; confidence: number } | null = null;
    const related: string[] = [];
    for (const s of candidates) {
      const k = this.keys(event, this.eventsOf(s.id));
      const token = k.t2.some((b) => b.startsWith("shared_token:"));
      const tier: Tier | null = k.t1.length ? "T1" : (token && k.t2.includes("participant_overlap")) || k.t2.includes("person_burst") || k.t2.some((b) => b.startsWith("shared_reference:")) ? "T2" : null;
      if (!tier) { if (k.t2.length || k.t3.length) related.push(s.id); continue; }
      const cand = { id: s.id, tier, keys: k, confidence: tier === "T1" ? 0.98 : 0.85 };
      if (!best || (best.tier !== "T1" && tier === "T1") || (best.tier === tier && this.score(k) > this.score(best.keys))) best = cand;
    }
    if (best) {
      const link = this.addLink(best.id, event.id, best.tier, [...best.keys.t1, ...best.keys.t2], best.confidence, VERSION);
      return { kind: "linked", situationId: best.id, link };
    }
    const created = this.store.create(session, event.meta.title.replace(/^Re:\s*/i, ""));
    if (related.length) { const s = this.store.get(created.id); s.relatedTo = related; this.store.save(s, s.version); }
    const link = this.addLink(created.id, event.id, "T3", ["new_situation"], 1, VERSION);
    return { kind: "created", situationId: created.id, link, relatedTo: related };
  }

  /** Merge: links move to the survivor; the absorbed Situation stays as a tombstone so this can be undone. */
  merge(survivorId: string, absorbedId: string, by: string, reason: string): MergeRecord {
    if (survivorId === absorbedId) throw new Error("a situation cannot be merged into itself");
    if (this.store.get(survivorId).state === "merged" || this.store.get(absorbedId).state === "merged") throw new Error("a merged situation cannot be merged again");
    const moved = this.activeLinks(absorbedId);
    moved.forEach((l) => { l.situationId = survivorId; }); this.dirty = true;
    const absorbed = this.store.get(absorbedId);
    absorbed.state = "merged"; absorbed.stateCause = `merged_into:${survivorId}`; absorbed.lineage.mergedInto = survivorId;
    this.store.save(absorbed, absorbed.version);
    const survivor = this.store.get(survivorId);
    survivor.lineage.mergedFrom.push(absorbedId);
    this.store.save(survivor, survivor.version);
    this.store.bumpContext(survivorId);
    const rec: MergeRecord = { id: this.ids.next("merge"), survivorId, absorbedId, movedLinkIds: moved.map((l) => l.id), atLinkSeq: this.seq, by, reason, at: this.clock.now() };
    this.merges.push(rec);
    return rec;
  }

  /** Unmerge: moved links go home; events that arrived after the merge are re-judged against both. */
  unmerge(mergeId: string): MergeRecord {
    const rec = this.merges.find((m) => m.id === mergeId);
    if (!rec || rec.undoneAt) throw new Error("merge not found or already undone");
    const home = new Set(rec.movedLinkIds);
    for (const l of this.links) if (home.has(l.id) && l.status === "active") l.situationId = rec.absorbedId;
    this.dirty = true;
    // Later arrivals only: links the correlator added to the survivor after this merge. Links that another
    // merge moved in are that merge's business and stay where they are.
    const movedElsewhere = new Set(this.merges.filter((m) => m.id !== rec.id && !m.undoneAt).flatMap((m) => m.movedLinkIds));
    const late = this.activeLinks(rec.survivorId).filter((l) => l.seq > rec.atLinkSeq && l.tier !== "user" && !movedElsewhere.has(l.id));
    for (const l of late) {
      const e = this.log.get(l.eventId);
      const toSurvivor = this.score(this.keys(e, this.eventsOf(rec.survivorId).filter((x) => x.id !== e.id)));
      const toAbsorbed = this.score(this.keys(e, this.eventsOf(rec.absorbedId)));
      if (toAbsorbed > toSurvivor) { l.situationId = rec.absorbedId; this.dirty = true; }
    }
    const absorbed = this.store.get(rec.absorbedId);
    absorbed.state = "forming"; absorbed.stateCause = `unmerged:${rec.id}`; absorbed.lineage.mergedInto = undefined;
    this.store.save(absorbed, absorbed.version);
    const survivor = this.store.get(rec.survivorId);
    survivor.lineage.mergedFrom = survivor.lineage.mergedFrom.filter((x) => x !== rec.absorbedId);
    this.store.save(survivor, survivor.version);
    this.store.bumpContext(rec.survivorId); this.store.bumpContext(rec.absorbedId);
    rec.undoneAt = this.clock.now();
    return rec;
  }

  /** Retention: every active link of a purged Situation is retracted here, so the index stays true. Returns the event ids. */
  retractAll(situationId: string, by: string, reason: string): string[] {
    const links = this.activeLinks(situationId);
    links.forEach((l) => { l.status = "retracted"; l.retractedBy = by; l.reason = reason; });
    this.dirty = true;
    return links.map((l) => l.eventId);
  }

  /** Split: the user says an event does not belong. It gets its own Situation and may not be re-linked here. */
  split(situationId: string, eventId: string, by: string, session: Session): string {
    const link = this.activeLinks(situationId).find((l) => l.eventId === eventId);
    if (!link) throw new Error("event is not linked to this situation");
    link.status = "retracted"; link.retractedBy = by; link.reason = "user_split"; this.dirty = true;
    const event = this.log.get(eventId);
    this.cannotLink.add(`${containerKey(event)}|${situationId}`);
    // The user separated a machine event from its group: the next event with the same key stays out as well.
    const mk = machineKey(event.meta.author, event.meta.title);
    if (mk) this.cannotLink.add(`mk:${mk}|${situationId}`);
    const fg = groupKey(event);
    if (fg) this.cannotLink.add(`fg:${fg}|${situationId}`); // security review 3G: the family-group key is split-durable too
    const created = this.store.create(session, event.meta.title.replace(/^Re:\s*/i, ""));
    const s = this.store.get(created.id); s.lineage.splitFrom = situationId; this.store.save(s, s.version);
    this.addLink(created.id, eventId, "user", ["user_split"], 1, by);
    this.store.bumpContext(situationId);
    return created.id;
  }
}
