/**
 * The shadow runner (Phase 3A): one bounded pull, understood and persisted, with a report.
 *   load (cursor, events, readings, evidence) -> replay the slice -> pull Gmail -> ingest -> read bodies just in time and
 *   ask the model, under budget -> run the slice's turns -> evidence pass (Phase 3A-C: bodies of shown Situations'
 *   machine notices, read just in time, two independent readers, claims only) -> persist -> report.
 * Shadow-only by construction: there is no Executor, no Decision API call and no provider write anywhere in this
 * module's imports. Nothing is shown to a user. The report answers the Phase 3A-1 inspection list: request log,
 * quota behaviour, cursor movement, leases, stored-data audit, model budget, Situation output.
 */
import { attentionOf, explainAttention } from "../attention.ts";
import { isAutomatedEvent } from "../capabilities.ts";
import { ContextPack } from "../contextPack.ts";
import type { Cursor, GmailAdapter, PullEvent } from "../connectors/gmailAdapter.ts";
import type { RequestLogEntry } from "../connectors/gmailTransport.ts";
import { processPending, runTurn } from "../orchestrator.ts";
import { canvas } from "../projection.ts";
import { combineEvidence, readBodyDeterministic, readMarkerOf, relateBodies, unreadableMarker, validEvidence, type BodyRefs, type EvidenceItem, type ModelEvidence } from "../evidence.ts";
import type { ExtractOutput, ModelFailure } from "../stubModel.ts";
import { derive } from "../derive.ts";
import { createSystem, marksOf, type Sys } from "../system.ts";
import { verifiedFromSelf } from "../trust.ts";
import type { Attention, Session, XEvent } from "../types.ts";
import { Clock, MINUTE } from "../util.ts";
import { prepare, seedSelf, uncertainNotices } from "./intake.ts";
import { PullProvider, ReadingCacheModel, ReplayProvider } from "./plumbing.ts";
import { forget, replay, type CursorRow, type ModelUsageRow, type ShadowPersistence } from "./store.ts";

/** How one pseudonymized text becomes a reading. Bedrock in live mode, the stub in fixtures mode. */
export type Reader = (text: string, tokens: string[]) => Promise<{ out: ExtractOutput | ModelFailure; usage?: ModelUsageRow }>;

export interface RunDeps {
  session: Session; accountId: string; selfEmail: string;
  adapter: GmailAdapter; requestLog: RequestLogEntry[];
  store: ShadowPersistence;
  read: Reader;
  /** Further confirmed addresses of the user (user-confirmed or account-backed). Never inferred. */
  selfIdentities?: string[];
  /** Header-only verdict for an automated notice the deterministic rules left uncertain; null keeps it "not understood". */
  adjudicate?: (subject: string, org: string) => Promise<{ verdict: "consequential" | "low_value" | "unclear" | null; usage?: ModelUsageRow }>;
  /** Ids of events to re-read this pull are bounded by this. Bodies are the heaviest Gmail reads and every one may cost a model call. */
  maxBodiesPerPull?: number;
  /**
   * Phase 3A-C: the model half of the evidence pass. Absent: no evidence pass runs. It receives the subject and the
   * pseudonymized body only, and must answer from the closed lists (see src/shadow/evidenceModel.ts).
   */
  readEvidence?: (subject: string, text: string, selfToken: string) => Promise<{ out: ModelEvidence | null; usage?: ModelUsageRow }>;
  /** Bodies the evidence pass may read in one pull. */
  maxEvidenceBodies?: number;
  /** false: no listing at all (no new mail, cursor and lease untouched); only stored events' bodies are re-read. */
  listMail?: boolean;
  /** Re-read bodies whose stored evidence has no model reading (the model failed when they were first read). */
  rereadEvidenceWithoutModel?: boolean;
  /** Matter reconciliation (src/system.ts `reconcile`). Absent: off. */
  reconcile?: boolean;
  now?: () => string;
  leaseMs?: number;
}

export interface Report {
  at: string; outcome: string;
  cursor: { before: Cursor; after: Cursor };
  lease: { verifiedUntil: string | null; lastError: string | null; reauthRequired: boolean; live: boolean };
  requests: { count: number; byPath: Record<string, number>; byStatus: Record<string, number>; retries: number; quotaUnits: number };
  events: { pulled: number; accepted: number; duplicates: number; deleted: number; byCategory: Record<string, number>; replayed: number };
  readings: { attempted: number; ok: number; possibleAsk: number; unsafe: number; failed: number; refusedByBudget: number; skippedByCap: number };
  model: { calls: number; inputTokens: number; outputTokens: number; costUsd: number; modelIds: string[] };
  canvas: { status: string; needsYou: number; mustKnow: number; message: string };
  situations: { id: string; title: string; state: string; cause: string; attention: string; kind: string; understanding: string; events: number; indicators: string[] }[];
  /** Phase 3A-C evidence pass: what was read, what the two readers said, and what it changed. */
  evidence: EvidenceReport;
  storedDataAudit: { longestLabel: number; labelsOver160: number; secretPatternHits: number; bodyLikeStrings: number; recipientsInLogs: number; invalidEvidence: number; skippedItemRows: number };
  turns: number;
}

export interface EvidenceReport {
  selected: number; skippedByCap: number; read: number; fetchFailed: number; modelOk: number; modelNoReading: number;
  claims: number; confirmed: number; agreed: number; disagreed: number;
  /** Per predicate and value: how many claims, and how many were confirmed. Codes only. */
  byPredicate: Record<string, Record<string, { claims: number; confirmed: number }>>;
  /** Levels of every live Situation computed with the evidence and with none, and the Situations it moved. */
  levelsWithout: Record<Attention, number>; levelsWith: Record<Attention, number>;
  changed: { situationId: string; from: string; to: string; reason: string }[];
}

const SECRET_RE = /\bya29\.[\w.-]+|\b1\/\/[\w-]{20,}|GOCSPX-[\w-]+|\bsk-[\w-]{10,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[\w-]{20,}\.[\w-]{20,}|(?:\d[ ./-]?){13,19}|\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/;
const LEASE_MS = 20 * MINUTE; // twice the proposed 10-minute pull interval

export async function runOnce(deps: RunDeps): Promise<Report> {
  const now = deps.now ?? (() => new Date().toISOString());
  const clock = new Clock(now());
  const { session, accountId, store } = deps;
  const sys: Sys = createSystem({ now: now(), session, selfIdentity: deps.selfEmail, accounts: [{ accountId, source: "gmail" }], reconcile: deps.reconcile });
  seedSelf(sys, deps.selfEmail, deps.selfIdentities);
  sys.model = new ReadingCacheModel();
  const cache = sys.model as ReadingCacheModel;

  // 1. Replay what is already known. No body exists, so nothing is re-read here.
  sys.provider = new ReplayProvider(session.tenantId, session.userId, deps.selfEmail);
  const [cursorRow, storedEvents, storedItems, storedEvidence] = await Promise.all([store.loadCursor(), store.loadEvents(), store.loadItems(), store.loadEvidence()]);
  const replayed = replay(sys, session.userId, storedEvents, storedItems, storedEvidence);
  const turnsBefore = sys.turns.length;
  const cursorBefore: Cursor = { historyId: cursorRow.historyId, backfillPageToken: cursorRow.backfillPageToken, backfillComplete: cursorRow.backfillComplete };

  // 2. Pull. Provider conditions are outcomes, and they decide the lease.
  const logStart = deps.requestLog.length;
  const pull = deps.listMail === false
    ? { outcome: "not_listed" as const, events: [], deletedObjectIds: [], cursor: cursorBefore, stats: { historyPages: 0, listPages: 0, metadataReads: 0, changed: 0, duplicatesDropped: 0 } }
    : await deps.adapter.pull(cursorBefore);
  const leaseMs = deps.leaseMs ?? LEASE_MS;
  const nextCursor: CursorRow = { ...cursorRow, ...pull.cursor };
  if (pull.outcome === "not_listed") {
    // Nothing was listed, so nothing says the source is current: the lease is not renewed and the cursor is kept.
  } else if (pull.outcome === "transient_failure" || pull.outcome === "reauth_required") {
    sys.leases.fail(accountId, "gmail", pull.outcome === "reauth_required" ? "reauth_required" : "unreachable", pull.outcome === "reauth_required");
    nextCursor.verifiedUntil = now(); nextCursor.lastError = pull.outcome; nextCursor.reauthRequired = pull.outcome === "reauth_required";
  } else {
    sys.leases.renew(accountId, "gmail");
    nextCursor.verifiedAt = now(); nextCursor.verifiedUntil = new Date(Date.parse(now()) + leaseMs).toISOString(); nextCursor.lastError = null; nextCursor.reauthRequired = false;
  }

  // 3. Ingest. Non-model categories are understood as "nothing derived" at once; their senders are marked automated.
  const accepted: { x: XEvent; pe: PullEvent }[] = [];
  let duplicates = 0;
  const byCategory: Record<string, number> = {};
  for (const pe of pull.events) {
    byCategory[pe.category] = (byCategory[pe.category] ?? 0) + 1;
    prepare(sys, pe.event, pe.category); // who sent it: the user, a machine or a person
    const r = sys.log.ingest(pe.event);
    if (r.status !== "accepted") { duplicates++; continue; }
    accepted.push({ x: r.event, pe });
    await store.saveEvent(r.event, pe.category);
  }
  // Automated notices the header rules could not decide: one small header-only question each. No body is read.
  const usage: ModelUsageRow[] = [];
  for (const e of uncertainNotices(sys, accepted.map((a) => a.x))) {
    if (!deps.adjudicate) break;
    const { senderOrg, settleUnclear } = await import("../consequence.ts");
    const v = await deps.adjudicate(e.meta.title, senderOrg(e.meta.author));
    if (v.usage) usage.push(v.usage);
    // Beta blocker 2: Decide is never the uncertainty bucket. The model looked at the subject and could not tell: a
    // bulk subject (newsletter, promo) with no trouble word is routine; anything else is worth knowing. Only a failed
    // or refused call leaves the notice unjudged (never quiet meanwhile).
    const verdict = v.verdict === "unclear" ? settleUnclear(e.meta.title, e.meta.descriptor?.category as string | undefined) : v.verdict;
    if (verdict) sys.adjudications.set(e.id, verdict);
  }
  const deletedIds = await store.markDeleted(pull.deletedObjectIds);
  for (const id of deletedIds) forget(sys, id);

  // 4. Bodies just in time, model under budget, readings into the cache. Bounded per pull.
  const provider = new PullProvider(session.tenantId, session.userId, deps.selfEmail);
  const toRead = eventsToRead(sys, accepted.map((a) => a.x), deps.maxBodiesPerPull ?? 40);
  const readings = { attempted: 0, ok: 0, possibleAsk: 0, unsafe: 0, failed: 0, refusedByBudget: 0, skippedByCap: toRead.skipped };
  for (const e of toRead.events) {
    let body: { body: string; attachmentNames: string[] };
    try { body = await deps.adapter.fetchBody(e.providerRef.objectId); }
    catch { continue; } // unreadable now: the slice will see "evidence unreadable" (transient) for this event
    provider.hold(e, body.body, body.attachmentNames);
    const pack = new ContextPack("pre", sys.packSeq.n, sys.graph);
    const text = pack.pseudonymize(body.body, e.meta.participants);
    readings.attempted++;
    const r = await deps.read(text, pack.tokens());
    if (r.usage) usage.push(r.usage);
    if ("failed" in r.out) { if (r.out.failed === "budget_exceeded") readings.refusedByBudget++; else readings.failed++; }
    cache.set(text, pack.tokens(), r.out);
  }

  // 5. The slice's turns, on this pull's bodies. New events are drained; an earlier event re-read this pull sits in
  //    an already-processed Situation, so that Situation gets a retry turn. Then the bodies are gone with the provider.
  sys.provider = provider;
  const turns = processPending(sys);
  const retried = new Set<string>();
  for (const e of toRead.events) {
    const sitId = sys.correlator.situationOf(e.id);
    if (!sitId || retried.has(sitId) || accepted.some((a) => a.x.id === e.id)) continue;
    retried.add(sitId);
    turns.push(runTurn(sys, sitId, "timer:retry"));
  }
  for (const e of toRead.events) {
    const got = sys.items.get(e.id);
    if (!got) continue;
    if (got.outcome === "ok") { readings.ok++; if (got.items.some((i) => i.kind === "possible_ask")) readings.possibleAsk++; }
    else readings.unsafe++;
  }
  sys.provider = new ReplayProvider(session.tenantId, session.userId, deps.selfEmail);

  // 5b. Evidence pass (Phase 3A-C). Only Situations the user would see now, only machine notices and unproven mail
  //     from the user's own addresses (people's mail is read by comm.understand above). Each body is fetched, read by
  //     the deterministic reader on the raw text, pseudonymized for the model, and dropped in the same iteration.
  const levelsWithout = levelsOf(sys, true);
  const ev: EvidenceReport = { selected: 0, skippedByCap: 0, read: 0, fetchFailed: 0, modelOk: 0, modelNoReading: 0, claims: 0, confirmed: 0, agreed: 0, disagreed: 0, byPredicate: {}, levelsWithout: levelsWithout.counts, levelsWith: levelsWithout.counts, changed: [] };
  const newEvidence: EvidenceItem[] = [];
  const readAt = now();
  if (deps.readEvidence) {
    // References and amounts of this pass's bodies, in memory only, to relate the bodies to each other; then dropped.
    const refsOf: { eventId: string; subject: string; refs: BodyRefs }[] = [];
    const pick = evidenceToRead(sys, deps.maxEvidenceBodies ?? 40, deps.rereadEvidenceWithoutModel ?? false);
    ev.selected = pick.events.length; ev.skippedByCap = pick.skipped;
    for (const e of pick.events) {
      let raw: string;
      const attempt = (readMarkerOf(sys, e.id)?.attempt ?? 0) + 1;
      try { raw = (await deps.adapter.fetchBody(e.providerRef.objectId)).body; }
      catch {
        // Recorded, so the body is not chosen again on every pull: it is retried only on request, at most three times.
        ev.fetchFailed++;
        const prev = readMarkerOf(sys, e.id);
        if (prev && prev.value === "body_read") { prev.attempt = attempt; newEvidence.push(prev); } // the good reading stays; the try is counted
        else { const m = unreadableMarker(sys, e, { readAt, attempt }); sys.evidence.set(e.id, [m]); newEvidence.push(m); }
        continue;
      }
      const det = readBodyDeterministic(raw, { occurredAt: e.occurredAt });
      const pack = new ContextPack("evidence", sys.packSeq.n++, sys.graph);
      const text = pack.pseudonymize(raw, [...e.meta.participants, deps.selfEmail]);
      raw = ""; // dropped: nothing below holds the raw body
      const r = await deps.readEvidence(pack.pseudonymize(e.meta.title, e.meta.participants), text, pack.tokenFor(sys.graph.selfId()));
      if (r.usage) usage.push(r.usage);
      if (r.out) ev.modelOk++; else ev.modelNoReading++;
      const claims = combineEvidence(sys, e, det, r.out, { readAt, attempt });
      refsOf.push({ eventId: e.id, subject: claims[0]!.subject, refs: det.refs });
      sys.evidence.set(e.id, claims); // replaces an earlier reading of the same body wholesale; older rows are filtered by readAt on load
      newEvidence.push(...claims);
      ev.read++;
    }
    for (const [eventId, relations] of relateBodies(refsOf)) { const m = readMarkerOf(sys, eventId); if (m) m.relations = relations; }
    refsOf.length = 0; // the references are gone with the bodies
    for (const c of newEvidence.filter((x) => x.predicate !== "read")) {
      ev.claims++; if (c.claimStatus === "CONFIRMED") ev.confirmed++;
      if (c.readings.deterministic !== null && c.readings.model !== null) { if (c.readings.deterministic === c.readings.model) ev.agreed++; else ev.disagreed++; }
      const slot = ((ev.byPredicate[c.predicate] ??= {})[c.predicate === "deadline" ? "date" : c.value] ??= { claims: 0, confirmed: 0 });
      slot.claims++; if (c.claimStatus === "CONFIRMED") slot.confirmed++;
    }
    const withEvidence = levelsOf(sys, false);
    ev.levelsWith = withEvidence.counts;
    for (const [id, l] of withEvidence.byId) { const before = levelsWithout.byId.get(id); if (before && before.level !== l.level) ev.changed.push({ situationId: id, from: before.level, to: l.level, reason: l.reason }); }
  }

  // 6. Persist: readings per touched event, processed marks, projections, operational records.
  const touched = new Set([...accepted.map((a) => a.x.id), ...toRead.events.map((e) => e.id)]);
  for (const id of touched) { const got = sys.items.get(id); if (got) await store.saveItems(id, got.revision, got.outcome, got.items); }
  await store.saveEvidence(newEvidence);
  await store.markProcessed(accepted.map((a) => a.x.id));
  await store.saveCursor(nextCursor);
  const situations = sys.store.all(session).filter((s) => s.state !== "merged");
  await store.saveSituations(situations);
  await store.saveTurns(turns);
  await store.saveRequestLog(deps.requestLog.slice(logStart));
  await store.saveModelUsage(usage);
  const view = canvas(sys, session);
  const sitRows = situations.map((s) => {
    const evs = sys.correlator.eventsOf(s.id);
    const indicators = [...new Set(evs.flatMap((e) => (sys.items.get(e.id)?.items ?? []).flatMap((i) => (i.kind === "possible_ask" ? i.indicators : []))))];
    // The computed level beside the stored state: the state is a trace of the last turn, the level is what is shown.
    return { id: s.id, title: s.title, state: s.state, cause: s.stateCause, attention: attentionOf(sys, s), kind: s.kind, understanding: s.understanding, events: evs.length, indicators };
  });
  for (const s of sitRows) await store.saveObservation(s.id, { ...s, title: undefined, at: now(), canvas: view.status });
  await store.retentionSweep();

  const log = deps.requestLog.slice(logStart);
  const count = (xs: string[]) => xs.reduce<Record<string, number>>((m, k) => ((m[k] = (m[k] ?? 0) + 1), m), {});
  const lease = sys.leases.get(accountId);
  return {
    at: now(), outcome: pull.outcome,
    cursor: { before: cursorBefore, after: pull.cursor },
    lease: { verifiedUntil: lease?.verifiedUntil ?? null, lastError: lease?.lastError ?? null, reauthRequired: lease?.reauthRequired ?? false, live: sys.leases.isLive(accountId) },
    requests: { count: log.length, byPath: count(log.map((l) => l.path)), byStatus: count(log.map((l) => String(l.status))), retries: log.filter((l) => l.attempt > 1).length, quotaUnits: log.reduce((n, l) => n + l.quotaUnits, 0) },
    events: { pulled: pull.events.length, accepted: accepted.length, duplicates: duplicates + pull.stats.duplicatesDropped, deleted: deletedIds.length, byCategory, replayed: replayed.ingested },
    readings,
    model: { calls: usage.length, inputTokens: usage.reduce((n, u) => n + u.inputTokens, 0), outputTokens: usage.reduce((n, u) => n + u.outputTokens, 0), costUsd: usage.reduce((n, u) => n + u.costUsd, 0), modelIds: [...new Set(usage.map((u) => u.modelId))] },
    canvas: { status: view.status, needsYou: view.needsYou, mustKnow: view.mustKnow, message: view.message },
    situations: sitRows,
    evidence: ev,
    storedDataAudit: { ...audit(sys, log, usage, clock), skippedItemRows: store.skippedItems ?? 0 },
    turns: sys.turns.length - turnsBefore,
  };
}

/** Which events need a body this pull: new model-eligible ones, plus earlier ones still not understood (attempts left). */
export function eventsToRead(sys: Sys, fresh: XEvent[], cap: number): { events: XEvent[]; skipped: number } {
  const candidates: XEvent[] = [];
  for (const e of sys.log.events) {
    if (e.source !== "gmail" || sys.marks.readByUser.has(e.id)) continue;
    const got = sys.items.get(e.id);
    const isFresh = fresh.some((f) => f.id === e.id);
    if (isAutomatedEvent(sys, e)) continue; // machines are judged from headers
    if (isFresh && !got) candidates.push(e);
    else if (got && got.outcome === "cannot_decide" && (sys.items.failures.get(e.id) ?? 0) < 3) candidates.push(e);
  }
  candidates.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)); // newest first when the cap bites
  return { events: candidates.slice(0, cap), skipped: Math.max(0, candidates.length - cap) };
}


/** Levels of every live Situation, computed with the evidence in place or with none (Phase 3A-C before/after). */
export function levelsOf(sys: Sys, withoutEvidence: boolean): { counts: Record<Attention, number>; byId: Map<string, ReturnType<typeof explainAttention>> } {
  const saved = sys.evidenceReader;
  if (withoutEvidence) sys.evidenceReader = { name: "none", factsFor: () => [] };
  try {
    const counts: Record<Attention, number> = { needs_you: 0, must_know: 0, not_fully_understood: 0, watching: 0, quiet: 0 };
    const byId = new Map<string, ReturnType<typeof explainAttention>>();
    for (const s of sys.store.all(sys.session).filter((x) => x.state !== "merged")) { const l = explainAttention(sys, s); counts[l.level]++; byId.set(s.id, l); }
    return { counts, byId };
  } finally { sys.evidenceReader = saved; }
}

/**
 * Which bodies the evidence pass reads (Phase 3A-C): events of Situations shown now (needs you, must know, not
 * understood) that are machine notices, or mail carrying the user's own address that no Sent mail vouches for. Never a
 * quiet or followed Situation, never one already read. Billing first, then support cases, then security and account
 * control, then other notices; newest first within a rank, when the cap bites.
 */
export function evidenceToRead(sys: Sys, cap: number, reread: boolean): { events: XEvent[]; skipped: number } {
  // Re-read on request only, at most three reads per body: a body read while the model was unavailable, or one that
  // could not be fetched.
  const retry = (id: string) => { const m = readMarkerOf(sys, id); return m !== undefined && (m.attempt ?? 1) < 3 && (m.value === "body_unreadable" || m.readings.model === null); };
  const PAY = (f: string) => f === "payment_failure" || f === "account_past_due";
  const SHOWN = new Set(["needs_you", "must_know", "not_fully_understood"]);
  const rankOf = (families: string[]): number => families.some(PAY) ? 0
    : families.some((f) => f.startsWith("support_case")) ? 1
    : families.some((f) => f.startsWith("security") || f === "auth_security" || f === "account_control_change") ? 2 : families.length ? 3 : 5;
  // One group per Situation. A payment Situation is read whole or not at all in a pass: its decline and receipt can
  // only be related while both bodies are in memory, so a group that does not fit is left for a later pass (review
  // round 2: a re-read decline must never crowd out the unread receipt).
  const groups: { events: XEvent[]; rank: number; newest: string }[] = [];
  for (const s of sys.store.all(sys.session)) {
    if (s.state === "merged") continue;
    // Phase 3G: a payment the sender's headers settled is read too, so the receipt is verified against the decline; a
    // case the vendor says it owns is read like a shown one (its next word may be "your move").
    const { level, reason } = explainAttention(sys, s);
    const settledPayment = derive(sys.correlator, sys.items, sys.graph, s.id, marksOf(sys)).notices.some((n) => n.status === "superseded" && n.families.some((f) => f === "payment_failure" || f === "account_past_due"));
    if (!SHOWN.has(level) && !settledPayment && reason !== "WAITING_ON_VENDOR") continue;
    const events = sys.correlator.eventsOf(s.id);
    const sitFamilies = events.flatMap((e) => (sys.items.get(e.id)?.items ?? []).flatMap((i) => (i.kind === "notice" ? i.families : [])));
    const picked: { e: XEvent; rank: number }[] = [];
    for (const e of events) {
      if (e.source !== "gmail" || (sys.evidence.has(e.id) && !(reread && retry(e.id)))) continue;
      const automated = isAutomatedEvent(sys, e);
      const unprovenSelf = !automated && sys.graph.isSelf(e.meta.author) && !verifiedFromSelf(sys.graph, e);
      if (!automated && !unprovenSelf) continue;
      const own = (sys.items.get(e.id)?.items ?? []).flatMap((i) => (i.kind === "notice" ? i.families : []));
      picked.push({ e, rank: unprovenSelf ? 4 : Math.min(rankOf(own), rankOf(sitFamilies) + 0.5) });
    }
    if (!picked.length) continue;
    if (sitFamilies.some(PAY)) {
      // Companions: the Situation's other payment notices, read again with it (each still within three reads).
      for (const e of events) {
        if (picked.some((x) => x.e === e) || !isAutomatedEvent(sys, e) || (readMarkerOf(sys, e.id)?.attempt ?? 0) >= 3) continue;
        const notice = (sys.items.get(e.id)?.items ?? []).some((i) => i.kind === "notice" && (i.families.some(PAY) || i.families.length === 0));
        if (notice) picked.push({ e, rank: 0 });
      }
    }
    groups.push({ events: picked.map((x) => x.e), rank: Math.min(...picked.map((x) => x.rank)), newest: picked.map((x) => x.e.occurredAt).sort().at(-1)! });
  }
  groups.sort((a, b) => a.rank - b.rank || b.newest.localeCompare(a.newest));
  const events: XEvent[] = []; let skipped = 0;
  for (const g of groups) { if (events.length + g.events.length <= cap) events.push(...g.events); else skipped += g.events.length; }
  return { events, skipped };
}

/** Stored-data audit over everything this run would persist: label caps, secret shapes, body-length strings, addresses in logs. */
function audit(sys: Sys, log: RequestLogEntry[], usage: ModelUsageRow[], _clock: Clock): Omit<Report["storedDataAudit"], "skippedItemRows"> {
  const items = sys.items.all();
  const labels = items.flatMap((i) => ("text" in i ? [i.text] : []).concat("what" in i ? [i.what] : []).concat("label" in i ? [i.label] : []));
  const evidence = [...sys.evidence.values()].flat();
  const durable = JSON.stringify({ items, evidence, situations: sys.store.all(sys.session), turns: sys.turns, links: sys.correlator.links });
  const strings = durable.match(/"[^"]{200,}"/g) ?? [];
  const opLogs = JSON.stringify({ log, usage, turns: sys.turns });
  return {
    longestLabel: Math.max(0, ...labels.map((l) => l.length)),
    labelsOver160: labels.filter((l) => l.length > 160).length,
    secretPatternHits: (durable.match(new RegExp(SECRET_RE.source, "g")) ?? []).length,
    bodyLikeStrings: strings.length,
    recipientsInLogs: (opLogs.match(/[\w.+-]+@[\w-]+\.[\w.]+/g) ?? []).length,
    invalidEvidence: evidence.filter((c) => !validEvidence(c)).length,
  };
}
