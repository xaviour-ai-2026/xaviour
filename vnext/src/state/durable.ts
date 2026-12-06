/**
 * vNext durable state (proposed production schema apps/web/db/migrations/0017_vnext_state.sql) and the rebuild of a
 * user's in-memory system from it. The durable form never holds an in-memory id (evt-N, party-N, item ids, sit-N):
 *   events     keyed by UUID; ordered by a global sequence shared with the journal
 *   readings   per event, with the header verdict EXPLICIT (an empty reading is never a "low value" verdict)
 *   items      people by address, never by party id; no item or event id
 *   evidence   event references by UUID
 *   journal    the user's card-level decisions and corrections, with the newest event their canvas included
 *   live       Live Now items the user resolved
 * Rebuild = deterministic replay: events in sequence order, each journal entry re-applied through the same API handler
 * at the point the user acted (so the offered-action and guard checks run again; never forced on a card that reads
 * differently), events deleted at the provider never replayed, unresolved sends restored into the ledger, Live Now
 * resolutions restored and versions lifted above anything handed out before. Situations stay derived.
 */
import { explainAttention } from "../attention.ts";
import { projectDetail } from "../clientDetail.ts";
import { projectSituation } from "../clientProjection.ts";
import { sha256 } from "../util.ts";
import { validEvidence, type EvidenceItem } from "../evidence.ts";
import { randomUUID } from "node:crypto";
import { refreshLive, resolvedItemsOf, restoreResolution, type LiveKind } from "../liveNow.ts";
import { decisionTurn, recordUserEvent, setState } from "../decisionApi.ts";
import { holdOf, processPending, runTurn, wake } from "../orchestrator.ts";
import { seedSelf, prepare } from "../shadow/intake.ts";
import { confirmedOutboundFromSelf } from "../trust.ts";
import { LogProvider, ReadingCacheModel } from "../shadow/plumbing.ts";
import type { CursorRow } from "../shadow/store.ts";
import { SentHistory, type SentLookupRow } from "../sentLookup.ts";
import { createSystem, type BriefTimely, type Sys } from "../system.ts";
import type { DerivedItem, IncomingEvent, Session, XEvent } from "../types.ts";
import { handle, handleReplay } from "../api/handler.ts";
import { restoreLease, withoutExecution } from "../api/storedSystem.ts";

export interface DurableEvent { id: string; seq: number; accountId: string; category: string; deletedAt: string | null; event: IncomingEvent }
/** A derived item as stored: no id, tenant or event; people named by address. */
export type DurableItem = { kind: DerivedItem["kind"] } & Record<string, unknown>;
export interface DurableReading { eventId: string; revision: string; outcome: "ok" | "cannot_decide"; verdict: "consequential" | "low_value" | null; reader: string; items: DurableItem[] }
export type DurableEvidence = Omit<EvidenceItem, "id" | "tenantId">;
export type JournalAction = "acknowledge" | "defer" | "confirm_settled" | "still_open" | "mark_read"
  | "this_is_mine" | "not_mine" | "someone_else_owns" | "already_handled" | "not_important" | "xaviour_got_this_wrong" | "xaviour_got_this_right";
export interface DurableAction { id: string; seq: number; situationKey: string; basedOnSeq: number; kind: "decision" | "correction"; action: JournalAction; params: Record<string, string>; cardVersion: number;
  /** When the user acted (the journal row's own time). Replay uses it to tell "the card changed" from "the date changed". */
  at?: string }
export interface DurableLive { situationKey: string; kind: LiveKind; expiresAt: string | null; resolvedAt: string }
export interface DurableSource { accountId: string; source: "gmail" | "google_calendar"; cursor: CursorRow }
/** A send's write-ahead record. What a restart needs: an unresolved outcome keeps its conversation on hold. */
export interface DurableSend { id: string; accountId: string; situationKey: string; anchorEventId: string; contentHash: string; status: "authorized" | "draft_created" | "sending" | "executed" | "unknown" | "failed"; draftProposalId: string | null; sendProposalId: string | null; sentMessageId: string | null; claimUntil?: string | null }
/** Everything stored for one user. Accounts in enrollment order: the first is the primary address. */
export interface UserState {
  session: Session; accounts: { accountId: string; email: string }[]; selfIdentities: string[];
  events: DurableEvent[]; readings: DurableReading[]; evidence: DurableEvidence[]; actions: DurableAction[]; live: DurableLive[]; sources: DurableSource[];
  sends: DurableSend[];
  /** Cached Sent lookups (migration 0022, src/sentLookup.ts). Absent when the store has no such table: no lookup runs. */
  sentLookups?: SentLookupRow[];
  /** Brief readings (migration 0024), newest per event. Absent when the store has none or the table is not there. */
  briefReadings?: ({ eventId: string } & BriefTimely)[];
  /** The owner's live memory rules (migration 0025). */
  memoryRules?: { id: string; senderDomain: string; kind: string }[];
  /** Release 114 (migration 0030): the owner's "never wait" addresses, lower case. */
  vip?: string[];
}
/** In-memory event id <-> durable UUID, for this build only. */
export interface IdMap { toMemory: Map<string, string>; toDurable: Map<string, string> }
export interface RebuildReport {
  ingested: number; forgotten: number; applied: number; skipped: { id: string; reasons: string[] }[];
  /** Release 103 (XAV-71): where a rebuild spends its time, content-free, so the slow part is measured, not guessed. */
  ms?: { events: number; journal: number; catchup: number; pending: number; versions: number; island: number };
}

const JOURNAL_ACTIONS = new Set<string>(["acknowledge", "defer", "confirm_settled", "still_open", "mark_read"]);
const JOURNAL_CORRECTIONS = new Set<string>(["this_is_mine", "not_mine", "someone_else_owns", "already_handled", "not_important", "xaviour_got_this_wrong", "xaviour_got_this_right"]);
/** Which fields of an item name a person (by party id in memory, by address when stored). */
const PARTY_FIELDS: Partial<Record<DerivedItem["kind"], string[]>> = { ask: ["from", "to"], possible_ask: ["from", "to"], commitment: ["owner", "counterpart"], answer: ["by"] };

/**
 * Items as stored. An item naming a person the graph cannot name by address cannot be stored faithfully: the caller
 * then stores the reading as not understood (never fewer asks than were read). `null` signals that.
 */
export function toDurableItems(sys: Sys, items: DerivedItem[]): DurableItem[] | null {
  let lost = false;
  const out = items.flatMap((i) => {
    const { id: _id, tenantId: _t, eventId: _e, ...rest } = i as DerivedItem & Record<string, unknown>;
    const out: DurableItem = { ...rest } as DurableItem;
    for (const f of PARTY_FIELDS[i.kind] ?? []) {
      const address = sys.graph.identityOf(String(out[f]));
      if (!address) { lost = true; return []; }
      out[f] = address;
    }
    return [out];
  });
  return lost ? null : out;
}

/** Items as the in-memory system needs them: fresh ids, this build's event id, people resolved from their address. */
function fromDurableItems(sys: Sys, eventId: string, items: DurableItem[]): DerivedItem[] {
  return items.flatMap((d) => {
    const out: Record<string, unknown> = { ...d, id: `${eventId}:${sys.ids.next("item")}`, tenantId: sys.session.tenantId, eventId };
    for (const f of PARTY_FIELDS[d.kind] ?? []) {
      if (typeof d[f] !== "string") return [];
      out[f] = sys.graph.resolve(d[f] as string).id;
    }
    return [out as unknown as DerivedItem];
  });
}

/**
 * Phase 3G: a reading stored before confirmed authorship counted directed the asks of the user's own outreach at the
 * user ("from you, to you"). On replay the direction is re-derived from today's rule (trust.ts): on a confirmed
 * outbound message they are the user's asks of the recipient. Labels and everything else stay as stored.
 */
function redirectOwnAsks(sys: Sys, e: XEvent, items: DerivedItem[]): DerivedItem[] {
  if (!confirmedOutboundFromSelf(sys.graph, e, sys.userContext.authored)) return items;
  const self = sys.graph.selfId();
  const other = e.meta.participants.map((i) => sys.graph.resolve(i).id).find((p) => p !== self);
  if (!other) return items;
  return items.map((i) => (i.kind === "ask" && i.from === self && i.to === self ? { ...i, to: other } : i));
}

/** Evidence with every event reference rewritten by `map`; null when a referenced event is unknown to it. */
function remapEvidence<T extends { eventId: string; sourceIds: string[]; relations?: EvidenceItem["relations"] }>(c: T, map: (id: string) => string | undefined): T | null {
  const eventId = map(c.eventId);
  if (!eventId) return null;
  return { ...c, eventId, sourceIds: c.sourceIds.flatMap((s) => map(s) ?? []), ...(c.relations ? { relations: c.relations.flatMap((r) => { const id = map(r.eventId); return id ? [{ ...r, eventId: id }] : []; }) } : {}) };
}
export function toDurableEvidence(c: EvidenceItem, ids: IdMap): DurableEvidence | null {
  const { id: _id, tenantId: _t, ...rest } = c;
  return remapEvidence(rest, (id) => ids.toDurable.get(id));
}
function fromDurableEvidence(sys: Sys, c: DurableEvidence, ids: IdMap): EvidenceItem | null {
  const m = remapEvidence(c, (id) => ids.toMemory.get(id));
  if (!m) return null;
  const item = { ...m, id: `evidence:${m.eventId}:${m.predicate}`, tenantId: sys.session.tenantId } as EvidenceItem;
  return validEvidence(item) ? item : null;
}

/**
 * Sends into the ledger the hold is read from. Sending or unknown (the engine may have reached the provider):
 * EXECUTION_OUTCOME_UNKNOWN until reconciled, never retried blindly. Executed: verified once its own sent message is in
 * the log, otherwise awaiting that echo. Authorized, draft only, or failed: no send was started, so nothing holds.
 * Executed means the engine had the provider's confirmation (the sent message's id): verified, as in the live path.
 */
function restoreSends(sys: Sys, state: UserState, ids: IdMap): void {
  for (const s of state.sends) {
    if (s.status !== "sending" && s.status !== "unknown" && s.status !== "executed") continue;
    const anchor = ids.toMemory.get(s.anchorEventId);
    if (!anchor) continue;
    const e = sys.log.get(anchor);
    // The asks the reply answered are not stored; a reply to a message answers that message's asks of the user, so an
    // executed send keeps covering them after a restart (never a second reply to the same message).
    const targetIds = (sys.items.get(anchor)?.items ?? []).filter((i) => i.kind === "ask" || i.kind === "possible_ask").map((i) => i.id);
    sys.sends.push({
      id: `send:${s.id}`, decisionId: s.id, accountId: e.providerRef.accountId, containerId: e.providerRef.containerId, anchorEventId: anchor,
      targetIds, acceptedTopics: {}, status: s.status === "executed" ? "executed" : "unknown", verified: s.status === "executed",
      ...(s.sentMessageId ? { messageId: s.sentMessageId } : {}),
    });
  }
  // The orchestrator's own turn places the hold (and the state it implies), exactly as after a live send.
  for (const sit of sys.store.all(sys.session).filter((x) => x.state !== "merged")) {
    if (holdOf(sys, sys.correlator.eventsOf(sit.id))) runTurn(sys, sit.id, "restore:send_ledger");
  }
}

/** The durable key of a Situation: its earliest stored event. Stable across replays (it is a UUID, not sit-N). */
export function situationKeyOf(sys: Sys, ids: IdMap, situationId: string): string | null {
  const first = sys.correlator.eventsOf(situationId).filter((e) => ids.toDurable.has(e.id))
    .sort((a, b) => Number(a.id.slice(4)) - Number(b.id.slice(4)))[0];
  return first ? ids.toDurable.get(first.id)! : null;
}

/**
 * What the user saw when they acted, in 16 hex characters: the card's reason and the open items with their status.
 * Replay re-applies a journal entry only while the card still reads the same, so a decision never covers an item the
 * user was not shown (a later re-read of a message, say). People are named by display, topics and families by code.
 */
export function cardDigest(sys: Sys, situationId: string): string | null {
  const card = projectSituation(sys, sys.session, situationId);
  const detail = card ? projectDetail(sys, sys.session, situationId) : null;
  if (!card || !detail) return null;
  const open = detail.open.map((o) => `${o.kind}|${o.status}|${o.party}|${[...o.topics].sort().join(",")}`).sort();
  return sha256(JSON.stringify({ reason: card.reasonCode, level: card.attentionLevel, open })).slice(0, 16);
}

/**
 * A card can read differently for no reason but the date (a notice raised by its body ages out of "needs you" after a
 * week). Asked only when today's digest differs: did the card, with the same mail, read as the user saw it AT THE TIME
 * they acted? The clock is set back for that one reading and restored. No recorded time: no (the old rule stands).
 * The entry is then still applied through the ordinary handler, which refuses anything today's card does not offer.
 */
function readSameWhenTaken(sys: Sys, situationId: string, digest: string, at: string | undefined): boolean {
  return asOf(sys, at, () => cardDigest(sys, situationId) === digest) === true;
}
/** One read-only question answered with the clock set back to `at`, then restored. Undefined when there is no usable time. */
function asOf<T>(sys: Sys, at: string | undefined, read: () => T): T | undefined {
  const then = at ? Date.parse(at) : NaN, now = sys.clock.nowMs();
  if (!Number.isFinite(then) || then >= now) return undefined;
  sys.clock.advance(then - now);
  try { return read(); } finally { sys.clock.advance(now - sys.clock.nowMs()); }
}

/** A journal entry that is the user's own word about the card, not an answer to how it read (see the replay). */
const userWord = (a: { kind: string; action: string; params: Record<string, string> }) =>
  (a.kind === "decision" && a.action === "acknowledge" && a.params.close === "1")   // "Not now" keeps its own time-based replay
  || (a.kind === "correction" && (a.action === "not_important" || a.action === "already_handled"));

/** The journal entry for a decision or correction the API just applied. Null for anything the journal does not keep. */
export function journalEntryFor(sys: Sys, ids: IdMap, basedOnSeq: number, situationId: string, kind: "decision" | "correction", body: Record<string, unknown>, cardVersion: number, digestBefore: string | null = null): Omit<DurableAction, "id" | "seq"> | null {
  const action = String(kind === "decision" ? body.action : body.correction);
  if (!(kind === "decision" ? JOURNAL_ACTIONS : JOURNAL_CORRECTIONS).has(action)) return null;
  const situationKey = situationKeyOf(sys, ids, situationId);
  if (!situationKey) return null;
  const params: Record<string, string> = {};
  if (kind === "decision" && action === "defer" && typeof body.until === "string") params.until = body.until;
  // The Brief page's "Done" on any card is an acknowledgement with `close` (src/api/handler.ts); replay needs the flag.
  if (kind === "decision" && action === "acknowledge" && (body.close === true || body.close === "1")) params.close = "1";
  if (kind === "correction" && typeof body.aspect === "string") params.aspect = body.aspect;
  if (digestBefore) params.d = digestBefore;
  return { situationKey, basedOnSeq, kind, action: action as JournalAction, params, cardVersion };
}

/** One user's system from their durable state, at `now`. */
export function rebuild(state: UserState, opts: { now: string; reconcile?: boolean; island?: boolean; referenceReplay?: boolean }): { sys: Sys; ids: IdMap; maxSeq: number; report: RebuildReport } {
  // XAV-71 (release 104): entries are applied in the handler's replay mode (one card refreshed, no response built);
  // `referenceReplay` keeps the previous full path, so tests can prove both rebuild the same system.
  const apply = opts.referenceReplay ? handle : handleReplay;
  const { session } = state;
  const primary = state.accounts[0];
  if (!primary) throw new Error("rebuild: the user has no enrolled account");
  const sys = createSystem({ now: opts.now, session, selfIdentity: primary.email, accounts: state.accounts.map((a) => ({ accountId: a.accountId, source: "gmail" as const })), reconcile: opts.reconcile });
  seedSelf(sys, primary.email, [...state.accounts.slice(1).map((a) => a.email), ...state.selfIdentities]);
  sys.model = new ReadingCacheModel();
  sys.provider = new LogProvider(sys.log, session.tenantId, session.userId, primary.email);
  // Before any replay: engagement and the first-contact rule read the cached Sent lookups on every turn.
  if (state.sentLookups) sys.sentHistory = new SentHistory(state.sentLookups);
  withoutExecution(sys);
  for (const a of state.accounts) {
    const src = state.sources.find((s) => s.accountId === a.accountId && s.source === "gmail");
    restoreLease(sys, a.accountId, src?.cursor ?? { historyId: null, backfillPageToken: null, backfillComplete: false, verifiedAt: null, verifiedUntil: null, lastError: "never_checked", reauthRequired: false });
  }
  const ids: IdMap = { toMemory: new Map(), toDurable: new Map() };
  const readings = new Map(state.readings.map((r) => [r.eventId, r]));
  const evidence = new Map<string, DurableEvidence[]>();
  for (const c of state.evidence) evidence.set(c.eventId, [...(evidence.get(c.eventId) ?? []), c]);
  const report: RebuildReport = { ingested: 0, forgotten: 0, applied: 0, skipped: [], ms: { events: 0, journal: 0, catchup: 0, pending: 0, versions: 0, island: 0 } };
  const clock = () => performance.now();
  const actions = [...state.actions].sort((a, b) => a.basedOnSeq - b.basedOnSeq || a.seq - b.seq);
  let next = 0;

  // A journal entry is applied once every event the user's canvas included is in, through the very handler that took
  // it: if the card no longer offers it (the history now reads differently), it is skipped and reported, never forced.
  // Past deferrals whose "it is due again" waits for the user's own later entries on the same card (see below):
  // card key → the deferral's date.
  const postponed = new Map<string, string>();
  /** Is there a later journal entry on this card that the user made before `untilIso`? (Needs the entries' own times.) */
  const answeredWhileDeferred = (key: string, untilIso: string): boolean =>
    actions.slice(next).some((x) => x.situationKey === key && !!x.at && Date.parse(x.at) < Date.parse(untilIso));
  const applyUpTo = (seq: number) => {
    const j0 = clock();
    try { applyUpToInner(seq); } finally { report.ms!.journal += clock() - j0; }
  };
  const applyUpToInner = (seq: number) => {
    while (next < actions.length && actions[next]!.basedOnSeq < seq) {
      const a = actions[next++]!;
      try {
      // The engine catches up on the mail before this entry (release 104: timed apart from the entry itself).
      const c0 = clock(); processPending(sys); report.ms!.catchup += clock() - c0;
      const anchor = ids.toMemory.get(a.situationKey);
      const situationId = anchor ? sys.correlator.situationOf(anchor) : undefined;
      const card = situationId ? projectSituation(sys, session, situationId) : null;
      if (!situationId || !card) { report.skipped.push({ id: a.id, reasons: ["SITUATION_GONE"] }); continue; }
      const { d, ...params } = a.params;
      // Release 102: the user's own word (Done = acknowledge + close, Not relevant, Already handled) is replayed
      // even when the card now reads differently (a due date passed, a reading arrived): skipping it brought closed cards
      // back after every rebuild (Ryanair and "Action required" were closed three times, 16-17 Nov). It still goes through
      // the handler below, and mail that arrived after it still reopens the card, exactly as it did live.
      if (d && !userWord(a) && cardDigest(sys, situationId) !== d && !readSameWhenTaken(sys, situationId, d, a.at)) { report.skipped.push({ id: a.id, reasons: ["CARD_CHANGED"] }); continue; }
      // A "Later" whose date has passed since: what the live system did then, and what its clock did after (it came
      // back as due). Same guards as the live decision: offered on the card, nothing unresolved, nothing unread.
      if (a.kind === "decision" && a.action === "defer" && params.until && Date.parse(params.until) <= sys.clock.nowMs()) {
        const sit = sys.store.get(situationId);
        // "Later" must have been on the card the user saw. A notice that has since aged out no longer offers it today,
        // but the reminder was asked for and is due: judged by the card as it read when the user acted (when recorded).
        const offersDefer = (c: typeof card | null) => !!c && [c.primaryAction, ...c.secondaryActions].some((x) => x?.action === "defer");
        const offered = offersDefer(card) || asOf(sys, a.at, () => offersDefer(projectSituation(sys, session, situationId))) === true;
        if (!offered || sit.hold || sit.understanding === "partial" || sit.state === "merged") { report.skipped.push({ id: a.id, reasons: [offered ? "CANNOT_DEFER_UNRESOLVED" : "NOT_OFFERED"] }); continue; }
        setState(sys, situationId, (s) => { s.state = "deferred"; s.stateCause = "USER_DEFERRED"; s.deferredUntil = new Date(Date.parse(params.until!)).toISOString(); });
        recordUserEvent(sys, "user.decision", situationId, { kind: "defer" });
        decisionTurn(sys, sit, "decision:defer:replayed", sit.state, ["REPLAYED_PAST_DEFERRAL"]);
        // What the user did next on this card BEFORE the reminder was due (closed it, corrected it) was said to a
        // deferred card: those entries are replayed first, and only then does the clock bring the reminder back.
        if (answeredWhileDeferred(a.situationKey, params.until)) postponed.set(a.situationKey, params.until); else wake(sys);
        report.applied++;
        continue;
      }
      const body = a.kind === "decision" ? { action: a.action, version: card.version, ...params } : { correction: a.action, version: card.version, ...params };
      let r = apply(sys, session, "POST", `/api/vnext/situations/${situationId}/${a.kind}`, body);
      // Release 102: "Not relevant" / "Already handled" on a card that no longer offers them (it aged out) still closes
      // it, as the user's Done would: their word was that this card is finished.
      if (r.status !== 200 && a.kind === "correction" && userWord(a) && ((r.body as { reasons?: string[] }).reasons ?? []).includes("NOT_OFFERED")) {
        r = apply(sys, session, "POST", `/api/vnext/situations/${situationId}/decision`, { action: "acknowledge", close: true, version: card.version });
      }
      if (r.status === 200) report.applied++;
      else report.skipped.push({ id: a.id, reasons: ((r.body as { reasons?: string[] }).reasons ?? [String(r.status)]) });
      } finally {
        // Whatever became of this entry (applied, skipped, refused): once nothing more the user said during the
        // deferral is left to replay, the postponed reminder comes due.
        if (postponed.has(a.situationKey) && !answeredWhileDeferred(a.situationKey, postponed.get(a.situationKey)!)) { postponed.delete(a.situationKey); wake(sys); }
      }
    }
  };

  // Evidence goes in with its event (what the user's canvas had when they acted); references to events not in yet are
  // dropped then, and restored by a final pass once every event has its in-memory id.
  const attach = (durableId: string) => {
    const memId = ids.toMemory.get(durableId);
    if (!memId) return;
    const claims = (evidence.get(durableId) ?? []).flatMap((c) => fromDurableEvidence(sys, c, ids) ?? []);
    if (claims.length) sys.evidence.set(memId, claims); else sys.evidence.delete(memId);
  };
  let maxSeq = 0;
  const e0 = clock();
  for (const e of [...state.events].sort((a, b) => a.seq - b.seq)) {
    applyUpTo(e.seq);
    // A message deleted at the provider is never replayed (its Situation reads as it did once it was gone).
    if (e.deletedAt) { report.forgotten++; continue; }
    const incoming: IncomingEvent = { ...e.event, tenantId: session.tenantId, userId: session.userId, providerRef: { ...e.event.providerRef, accountId: e.accountId }, meta: { ...e.event.meta } };
    const sender = prepare(sys, incoming, e.category);
    const r = sys.log.ingest(incoming);
    if (r.status !== "accepted") continue;
    ids.toMemory.set(e.id, r.event.id); ids.toDurable.set(r.event.id, e.id);
    report.ingested++; maxSeq = Math.max(maxSeq, e.seq);
    const reading = readings.get(e.id);
    // Fix 1: a machine's verdict comes back only when it was recorded as one; otherwise the subject stays unjudged.
    if (sender === "automated") { if (reading?.verdict) sys.adjudications.set(r.event.id, reading.verdict); }
    else if (reading) sys.items.set(r.event.id, reading.revision || r.event.providerRef.revision, redirectOwnAsks(sys, r.event, fromDurableItems(sys, r.event.id, reading.items)), reading.outcome);
    attach(e.id);
  }
  for (const durableId of evidence.keys()) attach(durableId);
  report.ms!.events = clock() - e0 - report.ms!.journal;   // the event loop, without the journal entries replayed inside it
  applyUpTo(Number.POSITIVE_INFINITY);
  const p0 = clock();
  processPending(sys);
  // XAV-71 (release 104): entries refreshed only their own card's island state (handler replay mode); once every entry
  // and message is in, every card is refreshed once, as the full path left it (review of 104: single-card routes read it).
  if (state.actions.length) refreshLive(sys);
  report.ms!.pending = clock() - p0;
  restoreSends(sys, state, ids);
  for (const l of state.live) {
    const anchor = ids.toMemory.get(l.situationKey);
    const situationId = anchor ? sys.correlator.situationOf(anchor) : undefined;
    if (situationId) restoreResolution(sys, situationId, l.kind, l.expiresAt, l.resolvedAt);
  }
  const v0 = clock();
  assignStableVersions(sys, session, state, ids);
  report.ms!.versions = clock() - v0;
  const i0 = clock();
  // Phase 4 island (pilot owner only): the Brief readings, by in-memory event id. The flag is set last, so nothing that
  // replayed above was judged with it; attention and Live Now read it from here on.
  if (opts.island && state.briefReadings?.length) {
    sys.brief = new Map(state.briefReadings.flatMap((b) => { const m = ids.toMemory.get(b.eventId); return m ? [[m, { tier: b.tier, kindOfThing: b.kindOfThing, stakes: b.stakes, timelyKind: b.timelyKind, timelyMoment: b.timelyMoment, action: b.action, deadline: b.deadline, consequence: b.consequence, settles: b.settles, ...(b.confidence ? { confidence: b.confidence } : {}) }] as const] : []; }));
    sys.island = true;
    sys.memoryRules = state.memoryRules ?? [];
  }
  if (opts.island && state.vip?.length) sys.vip = new Set(state.vip);
  report.ms!.island = clock() - i0;
  for (const k of Object.keys(report.ms!) as (keyof NonNullable<RebuildReport["ms"]>)[]) report.ms![k] = Math.round(report.ms![k]);
  return { sys, ids, maxSeq, report };
}

/**
 * Stable per-Situation versions (beta blocker 1). A card's version is a function of the Situation's OWN durable history:
 * the newest stored event linked to it, the newest journal entry applied to it, and the replay's own save count for it.
 * Identical state rebuilds to identical versions (a restart changes nothing); a correction, a new message, a merge or
 * a split changes that Situation's version and no other's. Live writes keep incrementing (situationStore.save), so a
 * card a client holds is refused as stale the moment its Situation changed, and only then.
 */
export function stableVersion(eventSeq: number, actionSeq: number, local: number, readings = ""): number {
  const s = `${eventSeq}:${actionSeq}:${local}:${readings}`;
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0; h2 = Math.imul(h2 ^ c, 0x27d4eb2f) >>> 0; }
  return (h1 % 0x100000) * 0x100000000 + h2 + 1; // below 2^52, never 0
}
function assignStableVersions(sys: Sys, session: Session, state: UserState, ids: IdMap): void {
  const seqOf = new Map(state.events.map((e) => [e.id, e.seq]));
  // A reading that changed without a new event (a verdict re-asked later) must move the version too (security review F3).
  const readingOf = new Map(state.readings.map((r) => [r.eventId, `${r.outcome}:${r.verdict ?? ""}:${r.revision}`]));
  const actionSeq = new Map<string, number>();
  for (const a of state.actions) {
    const anchor = ids.toMemory.get(a.situationKey);
    const sid = anchor ? sys.correlator.situationOf(anchor) : undefined;
    if (sid) actionSeq.set(sid, Math.max(actionSeq.get(sid) ?? 0, a.seq));
  }
  for (const s of sys.store.all(session)) {
    const durableIds = sys.correlator.eventsOf(s.id).map((e) => ids.toDurable.get(e.id) ?? "");
    const eventSeq = Math.max(0, ...durableIds.map((d) => seqOf.get(d) ?? 0));
    const readings = durableIds.map((d) => readingOf.get(d) ?? "").sort().join("|");
    sys.store.setVersion(s.id, stableVersion(eventSeq, actionSeq.get(s.id) ?? 0, s.version, readings));
  }
}

/** The provider-neutral fields an event is stored with: no in-memory id, no descriptor, no links. */
function incomingOf(e: XEvent): IncomingEvent {
  const m = e.meta;
  return { tenantId: e.tenantId, userId: e.userId, source: e.source, type: e.type, providerRef: { ...e.providerRef }, occurredAt: e.occurredAt,
    meta: { author: m.author, participants: [...m.participants], title: m.title, ...(m.replyTo ? { replyTo: m.replyTo } : {}), tokens: [...m.tokens], links: [], attachmentNames: [...m.attachmentNames], ...(m.startsAt ? { startsAt: m.startsAt } : {}) } };
}

/**
 * A processed in-memory system as durable state: what the ingest worker persists after a pull, and the local backfill
 * from the shadow store. Events get fresh UUIDs in ingestion order. The journal and sends are not part of it: they are
 * written when the user acts. A machine's reading keeps only its verdict (its notice is re-derived from the headers).
 */
export function snapshotState(sys: Sys, accounts: { accountId: string; email: string }[], selfIdentities: string[] = [], uuid: () => string = randomUUID): { state: UserState; ids: IdMap } {
  const ids: IdMap = { toMemory: new Map(), toDurable: new Map() };
  const provider = sys.log.events.filter((e) => e.source !== "user");
  const events: DurableEvent[] = provider.map((e, i) => {
    const id = uuid(); ids.toMemory.set(id, e.id); ids.toDurable.set(e.id, id);
    return { id, seq: i + 1, accountId: e.providerRef.accountId, category: String(e.meta.descriptor?.category ?? "human"), deletedAt: null, event: incomingOf(e) };
  });
  const readings: DurableReading[] = provider.flatMap((e): DurableReading[] => {
    const r = sys.items.get(e.id);
    const verdict = sys.adjudications.get(e.id) ?? null;
    if (e.meta.descriptor?.automated === true) return verdict ? [{ eventId: ids.toDurable.get(e.id)!, revision: e.providerRef.revision, outcome: "ok" as const, verdict, reader: "consequence.adjudicate@1", items: [] }] : [];
    if (!r) return [];
    const items = toDurableItems(sys, r.items);
    return [{ eventId: ids.toDurable.get(e.id)!, revision: r.revision, outcome: items ? r.outcome : "cannot_decide", verdict: null, reader: "comm.understand@1", items: items ?? [] }];
  });
  const evidence = [...sys.evidence.values()].flat().flatMap((c) => toDurableEvidence(c, ids) ?? []);
  const live = sys.store.all(sys.session).flatMap((s) => resolvedItemsOf(sys, s.id).flatMap((l) => {
    const key = situationKeyOf(sys, ids, s.id);
    return key && l.resolvedAt ? [{ situationKey: key, kind: l.kind, expiresAt: l.expiresAt, resolvedAt: l.resolvedAt }] : [];
  }));
  const sources: DurableSource[] = sys.leases.all().filter((l) => l.source === "gmail").map((l) => ({
    accountId: l.accountId, source: "gmail" as const,
    cursor: { historyId: null, backfillPageToken: null, backfillComplete: true, verifiedAt: l.verifiedAt === "never" ? null : l.verifiedAt, verifiedUntil: l.verifiedAt === "never" ? null : l.verifiedUntil, lastError: l.lastError ?? null, reauthRequired: l.reauthRequired ?? false },
  }));
  return { state: { session: sys.session, accounts, selfIdentities, events, readings, evidence, actions: [], live, sources, sends: [], ...(sys.sentHistory ? { sentLookups: sys.sentHistory.all() } : {}) }, ids };
}

/**
 * The derivation's durable index (vnext_situation_index + vnext_event_log.situation_key): each Situation's key, whether
 * it is open, its level and newest event, and its events. Retention reads it; an open Situation keeps its events.
 */
export function indexOf(sys: Sys, ids: IdMap): { situationKey: string; open: boolean; attentionLevel: string; firstEventAt: string; lastEventAt: string; eventIds: string[] }[] {
  return sys.store.all(sys.session).filter((s) => s.state !== "merged").flatMap((s) => {
    const key = situationKeyOf(sys, ids, s.id);
    const events = sys.correlator.eventsOf(s.id).filter((e) => ids.toDurable.has(e.id));
    if (!key || !events.length) return [];
    const level = explainAttention(sys, s).level;
    const times = events.map((e) => e.occurredAt).sort();
    return [{ situationKey: key, open: level !== "quiet" || s.state !== "resolved", attentionLevel: level,
      firstEventAt: times[0]!, lastEventAt: times.at(-1)!, eventIds: events.map((e) => ids.toDurable.get(e.id)!) }];
  });
}
