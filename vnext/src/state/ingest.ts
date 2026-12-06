/**
 * Production-style ingest over vNext DURABLE state (0017): one bounded, request-triggered run for one enrolled account.
 *   load (durable state) -> rebuild the user's system -> pull Gmail incrementally (history cursor) -> store the new
 *   events -> read bodies just in time, ask the model under budget -> the slice's turns -> evidence pass -> persist
 *   readings, evidence, cursor, index, spend -> retention.
 * Rules that make it safe to run from a request, across tasks and after a crash:
 *   - no loop and no timer here: the caller runs it once, under the account's ingest lease (PgStateStore.claimIngest);
 *   - every write is idempotent (events by dedupe key, readings and evidence upserted), and the cursor moves only in the
 *     same transaction that stored the events, so a crash mid-run loses nothing and repeats nothing;
 *   - a failed read never renews freshness: the lease fails closed (DEGRADED / RECONNECT), the cursor stays;
 *   - a body is read into memory for this run only, pseudonymized for the model, and dropped; it is never stored;
 *   - the model is bounded per run and per day (ModelBudget); when exhausted, messages stay "not understood", never quiet.
 * Framework-free: the application passes the stores (one transaction per phase) and the adapter; tests pass fakes.
 */
import { ContextPack } from "../contextPack.ts";
import type { Cursor, GmailAdapter, PullEvent } from "../connectors/gmailAdapter.ts";
import type { RequestLogEntry } from "../connectors/gmailTransport.ts";
import { combineEvidence, readBodyDeterministic, readMarkerOf, relateBodies, unreadableMarker, type BodyRefs, type EvidenceItem } from "../evidence.ts";
import { processPending, runTurn } from "../orchestrator.ts";
import { senderOrg, settleUnclear } from "../consequence.ts";
import { prepare, uncertainNotices } from "../shadow/intake.ts";
import { PullProvider, ReadingCacheModel, ReplayProvider } from "../shadow/plumbing.ts";
import type { Reader, RunDeps } from "../shadow/runner.ts";
import { eventsToRead, evidenceToRead } from "../shadow/runner.ts";
import { runSentLookups, type SentLookup, type SentLookupReport, type SentLookupRow } from "../sentLookup.ts";
import { forget } from "../shadow/store.ts";
import type { CursorRow, ModelUsageRow } from "../shadow/store.ts";
import type { XEvent } from "../types.ts";
import { measureWaiting, type WaitingCounts } from "../brief/waitingShadow.ts";
import { emptyClosure, emptyDeadline, measureReading, type ClosureCounts, type DeadlineCounts } from "../brief/closureShadow.ts";
import { applyMemory, senderDomainOf, type MemoryRule } from "../brief/memoryRules.ts";
import { backfillCandidates, eachAtOnce } from "../brief/backfill.ts";
import { MINUTE } from "../util.ts";
import { indexOf, rebuild, toDurableEvidence, toDurableItems, type DurableEvent, type DurableEvidence, type DurableReading, type DurableSource, type UserState } from "./durable.ts";

/**
 * Brief shadow (owner-only, 16 Nov 2026): the Brief's reading of a body, as closed codes only. It rides on the bodies the
 * evidence pass already fetches, is stored beside them and changes nothing a user sees. A failure is counted, never thrown.
 */
export interface BriefShadowReading { reading: Record<string, string | boolean | null>; promptVersion: string; usage?: ModelUsageRow }
export interface BriefShadowRow { eventId: string; reading: Record<string, string | boolean | null>; promptVersion: string; /** In memory only, to match memory rules; never stored with the reading. */ senderDomain?: string }

/** What one run needs from the durable store. PgStateStore provides it; tests use MemoryStateStore (tests/shadow). */
export interface IngestStore {
  loadUserState(): Promise<UserState>;
  appendEvent(e: Omit<DurableEvent, "id" | "seq" | "deletedAt"> & { id?: string }): Promise<{ id: string; seq: number } | null>;
  markDeleted(accountId: string, objectIds: string[]): Promise<string[]>;
  markProcessed(eventIds: string[]): Promise<void>;
  saveReading(r: DurableReading): Promise<void>;
  saveEvidence(c: DurableEvidence): Promise<void>;
  saveSource(s: DurableSource): Promise<void>;
  writeIndex(rows: ReturnType<typeof indexOf>): Promise<void>;
  saveModelSpend(rows: ModelUsageRow[]): Promise<void>;
  retentionSweep(): Promise<number>;
  /** Cached Sent lookups (migration 0022). Optional: a store without the table offers no lookups (loadUserState omits them). */
  saveSentLookups?(rows: SentLookupRow[]): Promise<void>;
  /** Brief shadow readings (migration 0024). Optional: a store without the table simply keeps none. */
  saveBriefReadings?(rows: BriefShadowRow[]): Promise<void>;
  /** The owner's live "Not relevant" rules (migration 0025). Optional: a store without the table has none. */
  loadMemoryRules?(): Promise<MemoryRule[]>;
}

export interface IngestDeps {
  account: { accountId: string; email: string };
  /** One transaction per call: load, then persist. The application binds it to the user's tenant context. */
  tx<T>(fn: (store: IngestStore) => Promise<T>): Promise<T>;
  adapter: GmailAdapter; requestLog: RequestLogEntry[];
  read: Reader;
  /** Matter reconciliation (src/system.ts `reconcile`). Must equal what the read path passes for this user. Absent: off. */
  reconcile?: boolean;
  /** Brief island (phase 4). Must equal what the read path passes for this user, so stored levels match what is shown. */
  island?: boolean;
  /** Brief phase 5: each person's reply times in hours (pilot owner with Tidy on). Absent: no waiting measurement. */
  replyTimes?: ReadonlyMap<string, number[]>;
  adjudicate?: RunDeps["adjudicate"];
  /** Stored notices still without a verdict re-asked per pull (beta blocker 2). Default 10. */
  maxReadjudications?: number;
  readEvidence?: RunDeps["readEvidence"];
  /** Phase 6: how many open cards without a Brief reading to read per run (pilot owner with the page on). 0 or absent: none. */
  briefBackfill?: number;
  /** Release 113: "newest" for a new user's first batch (brief/backfill.ts); how many readings run at the same time (default 1, at most 8). */
  briefBackfillOrder?: "backlog" | "newest";
  briefBackfillAtOnce?: number;
  /** Brief shadow: a second reading of the same pseudonymized body. Absent: off (every user but the pilot owner). */
  readBrief?: (m: { receivedOn: string; subject: string; text: string }) => Promise<BriefShadowReading | null>;
  maxBodiesPerPull?: number; maxEvidenceBodies?: number;
  /** While the first 14 days are still being paged in, fewer evidence bodies per run: the rest are read by the runs that follow. Default 20. */
  maxEvidenceBodiesWhileBackfilling?: number;
  now?: () => string;
  /** How long a successful read keeps the source "current". The caller asks for a new run once it is older than its own threshold. */
  leaseMs?: number;
  /** Stage boundaries of this run, for a progress line. Counts only; never a subject, address or body. */
  onProgress?: (p: IngestProgress) => void;
  /**
   * Background runs (the 15-minute sync): when the pull brought nothing new and deleted nothing, skip the model retries
   * of earlier notices and the evidence pass, so an unattended run with no new mail spends no model budget. Classification
   * of new mail is unchanged. (The app's background runs also pass maxReadjudications 0; retries then run when the user
   * opens the Dock.)
   */
  skipRetriesWhenQuiet?: boolean;
  /**
   * Recovery 2026-11-05: the read-only Sent lookup for ambiguous senders (src/sentLookup.ts; the app passes
   * GmailAdapter.sentToAddress). Runs only when the stored state carries the lookup cache. Absent: no lookup.
   */
  sentLookup?: SentLookup;
  /** New addresses looked up per run. Default MAX_SENT_LOOKUPS_PER_RUN (10). */
  maxSentLookups?: number;
}

/** Where one run is: the stage, and how many of the bounded bodies of this run are read so far. */
export interface IngestProgress { stage: "pulling" | "reading" | "evidence" | "saving"; pulled: number; bodiesRead: number; bodiesTotal: number }

export interface IngestReport {
  at: string; outcome: string; reauthRequired: boolean;
  cursor: { before: Cursor; after: Cursor };
  events: { pulled: number; stored: number; duplicates: number; deleted: number; replayed: number };
  readings: { attempted: number; ok: number; notUnderstood: number; refusedByBudget: number; failed: number; skippedByCap: number; unreadable: number };
  evidence: { selected: number; read: number; claims: number; unreadable: number };
  model: { calls: number; costUsd: number };
  index: { situations: number; open: number };
  retention: number;
  requests: number;
  /** Automated notices the header rules could not decide: still without a verdict after this run, and RE-ASKED ones this
   *  run settled. Verdicts given to new mail do not count: they say nothing about whether retrying the backlog helps. */
  verdicts: { pending: number; settled: number };
  /** Sent lookups this run (counts only): candidates seen, asked, answered "wrote", failed. */
  sentLookups: { candidates: number; checked: number; wrote: number; failed: number };
  /** Brief phase 5, measured only: waiting cards and how many are silent longer than usual. */
  waiting?: WaitingCounts;
  /** Brief shadow counts (absent when the shadow is off). check = readings that would be shown as "Check this". */
  brief?: { read: number; backfilled: number; failed: number; /** Why the first failed reading failed: the error's name, status and API error type only, never mail content. */ failedWhy?: string; needsOwner: number; check: number; /** The same counts after the owner's memory rules (phase 2). */ afterMemory: { needsOwner: number; check: number; moved: number; heldByFloor: number }; /** Phase 3, measured only. */ closure: ClosureCounts; deadline: DeadlineCounts };
}

const LEASE_MS = 20 * MINUTE;


/** A failed Brief reading in a few safe words for the log: error name, HTTP status and the "anthropic api 4xx type"
 *  message our own client builds (anthropicBackend.ts). Any other message is dropped: it could quote mail. */
function briefWhy(err: unknown): string {
  const e = err as { name?: unknown; status?: unknown; message?: unknown };
  const msg = typeof e?.message === "string" && /^((anthropic|bedrock) api \d{1,3} [a-z_]{1,40}|model refused|model answer cut off)$/.test(e.message) ? e.message : "";
  return [typeof e?.name === "string" ? e.name : "unknown", typeof e?.status === "number" ? String(e.status) : "", msg].filter(Boolean).join(" ").slice(0, 120);
}

export async function ingestOnce(deps: IngestDeps): Promise<IngestReport> {
  const now = deps.now ?? (() => new Date().toISOString());
  const { accountId } = deps.account;

  // 1. The user's system from durable state (same rebuild the canvas uses). Nothing is read from Gmail here.
  const state = await deps.tx((s) => s.loadUserState());
  if (!state.accounts.some((a) => a.accountId === accountId)) throw new Error("ingest: the account is not enrolled for this user");
  const built = rebuild(state, { now: now(), reconcile: deps.reconcile, island: deps.island });
  const sys = built.sys, ids = built.ids;
  const cache = sys.model as ReadingCacheModel;
  const source = state.sources.find((s) => s.accountId === accountId && s.source === "gmail");
  const cursorRow: CursorRow = source?.cursor ?? { historyId: null, backfillPageToken: null, backfillComplete: false, verifiedAt: null, verifiedUntil: null, lastError: null, reauthRequired: false };
  const cursorBefore: Cursor = { historyId: cursorRow.historyId, backfillPageToken: cursorRow.backfillPageToken, backfillComplete: cursorRow.backfillComplete };

  // 2. Pull. Provider conditions are outcomes, never exceptions; they decide the lease.
  const logStart = deps.requestLog.length;
  const progress: IngestProgress = { stage: "pulling", pulled: 0, bodiesRead: 0, bodiesTotal: 0 };
  const report = (patch: Partial<IngestProgress>) => { Object.assign(progress, patch); deps.onProgress?.({ ...progress }); };
  report({});
  const pull = await deps.adapter.pull(cursorBefore);
  report({ pulled: pull.events.length });
  const nextCursor: CursorRow = { ...cursorRow, ...pull.cursor };
  let reauth = pull.outcome === "reauth_required";
  const failed = pull.outcome === "transient_failure" || reauth;
  if (failed) {
    sys.leases.fail(accountId, "gmail", reauth ? "reauth_required" : "unreachable", reauth);
    nextCursor.verifiedUntil = now(); nextCursor.lastError = pull.outcome; nextCursor.reauthRequired = reauth;
  }

  // 3. Ingest the new events in memory. Machines are marked; duplicates (already replayed from state) are dropped.
  const accepted: { x: XEvent; pe: PullEvent }[] = [];
  let duplicates = 0;
  for (const pe of pull.events) {
    prepare(sys, pe.event, pe.category);
    const r = sys.log.ingest(pe.event);
    if (r.status !== "accepted") { duplicates++; continue; }
    accepted.push({ x: r.event, pe });
  }
  // 3b. Recovery 2026-11-05: who the user wrote to before the synced window, for ambiguous senders only, before any turn
  // reads it. Bounded and cached; a failure leaves the address "unknown"; a reconnect requirement stops the reads below.
  let lookups: SentLookupReport | null = null;
  if (deps.sentLookup && sys.sentHistory && !failed) {
    lookups = await runSentLookups(sys, deps.sentLookup, { max: deps.maxSentLookups });
    if (lookups.error && deps.adapter.isReauth(lookups.error)) reauth = true;
  }
  const usage: ModelUsageRow[] = [];
  const briefRows: BriefShadowRow[] = []; let briefFailed = 0, backfilled = 0; let briefFailedWhy: string | undefined;
  const afterMemory = { needsOwner: 0, check: 0, moved: 0, heldByFloor: 0 };
  let waitingCounts: WaitingCounts | undefined;
  const closure = emptyClosure(), deadlineFallback = emptyDeadline();
  const newVerdicts = new Map<string, "consequential" | "low_value">();
  for (const e of uncertainNotices(sys, accepted.map((a) => a.x))) {
    if (!deps.adjudicate) break;
    const v = await deps.adjudicate(e.meta.title, senderOrg(e.meta.author));
    if (v.usage) usage.push(v.usage);
    // Beta blocker 2: an "unclear" verdict is settled without guessing quiet (consequence.ts settleUnclear), never
    // left for Decide. A failed or refused call stays unjudged.
    const verdict = v.verdict === "unclear" ? settleUnclear(e.meta.title, e.meta.descriptor?.category as string | undefined) : v.verdict;
    if (verdict) { sys.adjudications.set(e.id, verdict); newVerdicts.set(e.id, verdict); }
  }
  // Beta blocker 2, the other half: a notice stored earlier WITHOUT a verdict (a failed or refused call, or a run before
  // this rule) is asked again, a few per pull, so "not understood" is a state that ends, never a bucket.
  const readjudicated: XEvent[] = [];
  const quietSkip = deps.skipRetriesWhenQuiet === true && accepted.length === 0 && pull.deletedObjectIds.length === 0;
  if (deps.adjudicate && !failed && !quietSkip) {
    const acceptedIds = new Set(accepted.map((a) => a.x.id));
    // Newest first, and a notice the model keeps failing on is retired after MAX attempts in this process (security
    // review F2: a bounded, rotating window, never the same ten forever).
    const pending = uncertainNotices(sys, sys.log.events.filter((x) => !acceptedIds.has(x.id) && (sys.items.failures.get(x.id) ?? 0) < 3)).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
    for (const e of pending.slice(0, deps.maxReadjudications ?? 10)) {
      const v = await deps.adjudicate(e.meta.title, senderOrg(e.meta.author));
      if (v.usage) usage.push(v.usage);
      const verdict = v.verdict === "unclear" ? settleUnclear(e.meta.title, e.meta.descriptor?.category as string | undefined) : v.verdict;
      if (verdict) { sys.adjudications.set(e.id, verdict); newVerdicts.set(e.id, verdict); readjudicated.push(e); }
      else sys.items.failures.set(e.id, (sys.items.failures.get(e.id) ?? 0) + 1);
    }
  }
  const deletedMem: string[] = [];
  for (const objectId of pull.deletedObjectIds) {
    const e = sys.log.events.find((x) => x.providerRef.accountId === accountId && x.providerRef.objectId === objectId);
    if (e) { forget(sys, e.id); deletedMem.push(e.id); }
  }

  // 4. Bodies just in time, the model under budget, readings into the cache. A reconnect requirement stops the reads.
  const provider = new PullProvider(sys.session.tenantId, sys.session.userId, deps.account.email);
  const toRead = failed ? { events: [] as XEvent[], skipped: 0 } : eventsToRead(sys, accepted.map((a) => a.x), deps.maxBodiesPerPull ?? 40);
  const readings = { attempted: 0, ok: 0, notUnderstood: 0, refusedByBudget: 0, failed: 0, skippedByCap: toRead.skipped, unreadable: 0 };
  report({ stage: "reading", bodiesTotal: toRead.events.length });
  for (const e of toRead.events) {
    if (reauth) break;
    report({ bodiesRead: progress.bodiesRead + 1 });
    let body: { body: string; attachmentNames: string[] };
    try { body = await deps.adapter.fetchBody(e.providerRef.objectId); }
    catch (err) { readings.unreadable++; if (deps.adapter.isReauth(err)) reauth = true; continue; }
    provider.hold(e, body.body, body.attachmentNames);
    const pack = new ContextPack("pre", sys.packSeq.n, sys.graph);
    const text = pack.pseudonymize(body.body, e.meta.participants);
    body.body = ""; // the raw text lives in the provider for this run's turns only
    readings.attempted++;
    const r = await deps.read(text, pack.tokens());
    if (r.usage) usage.push(r.usage);
    if ("failed" in r.out) { if (r.out.failed === "budget_exceeded") readings.refusedByBudget++; else readings.failed++; }
    cache.set(text, pack.tokens(), r.out);
  }
  if (reauth && !failed) { sys.leases.fail(accountId, "gmail", "reauth_required", true); nextCursor.verifiedUntil = now(); nextCursor.lastError = "reauth_required"; nextCursor.reauthRequired = true; }

  // 5. The slice's turns on this run's bodies; an earlier event re-read now gets its Situation a retry turn.
  sys.provider = provider;
  processPending(sys);
  const retried = new Set<string>();
  for (const e of [...toRead.events, ...readjudicated]) {
    const sitId = sys.correlator.situationOf(e.id);
    if (!sitId || retried.has(sitId) || accepted.some((a) => a.x.id === e.id)) continue;
    retried.add(sitId);
    runTurn(sys, sitId, "timer:retry");
  }
  // An earlier Situation whose sender the lookup now shows the user wrote to: its turn runs again (first contact no more).
  const wrote = new Set((lookups?.checked ?? []).filter((r) => r.wrote).map((r) => r.address));
  for (const e of wrote.size ? sys.log.events : []) {
    const sitId = wrote.has(e.meta.author.trim().toLowerCase()) ? sys.correlator.situationOf(e.id) : undefined;
    if (!sitId || retried.has(sitId)) continue;
    retried.add(sitId);
    runTurn(sys, sitId, "timer:retry");
  }
  for (const e of toRead.events) {
    const got = sys.items.get(e.id);
    if (!got) continue;
    if (got.outcome === "ok") readings.ok++; else readings.notUnderstood++;
  }

  // 5b. Evidence pass: bodies of shown Situations' machine notices, read and dropped in the same iteration.
  const ev = { selected: 0, read: 0, claims: 0, unreadable: 0 };
  const newEvidence: EvidenceItem[] = [];
  const readAt = now();
  if (deps.readEvidence && !failed && !reauth && !quietSkip) {
    const refsOf: { eventId: string; subject: string; refs: BodyRefs }[] = [];
    const cap = pull.outcome === "backfilling" ? Math.min(deps.maxEvidenceBodies ?? 40, deps.maxEvidenceBodiesWhileBackfilling ?? 20) : deps.maxEvidenceBodies ?? 40;
    const pick = evidenceToRead(sys, cap, false);
    ev.selected = pick.events.length;
    report({ stage: "evidence", bodiesRead: 0, bodiesTotal: pick.events.length });
    for (const e of pick.events) {
      if (reauth) break;
      let raw: string;
      const attempt = (readMarkerOf(sys, e.id)?.attempt ?? 0) + 1;
      report({ bodiesRead: progress.bodiesRead + 1 });
      try { raw = (await deps.adapter.fetchBody(e.providerRef.objectId)).body; }
      catch (err) {
        ev.unreadable++;
        if (deps.adapter.isReauth(err)) { reauth = true; break; }
        const prev = readMarkerOf(sys, e.id);
        if (prev && prev.value === "body_read") { prev.attempt = attempt; newEvidence.push(prev); }
        else { const m = unreadableMarker(sys, e, { readAt, attempt }); sys.evidence.set(e.id, [m]); newEvidence.push(m); }
        continue;
      }
      const det = readBodyDeterministic(raw, { occurredAt: e.occurredAt });
      const pack = new ContextPack("evidence", sys.packSeq.n++, sys.graph);
      const text = pack.pseudonymize(raw, [...e.meta.participants, deps.account.email]);
      raw = "";
      const subject = pack.pseudonymize(e.meta.title, e.meta.participants);
      const r = await deps.readEvidence(subject, text, pack.tokenFor(sys.graph.selfId()));
      if (r.usage) usage.push(r.usage);
      if (deps.readBrief) {
        // Shadow only: whatever happens here, the run goes on exactly as it would without it.
        try { const b = await deps.readBrief({ receivedOn: e.occurredAt.slice(0, 10), subject, text }); if (b) { briefRows.push({ eventId: e.id, reading: b.reading, promptVersion: b.promptVersion, senderDomain: senderDomainOf(e.meta.author) }); if (b.usage) usage.push(b.usage); } }
        catch (err) { briefFailed++; briefFailedWhy ??= briefWhy(err); }
      }
      const claims = combineEvidence(sys, e, det, r.out, { readAt, attempt });
      refsOf.push({ eventId: e.id, subject: claims[0]!.subject, refs: det.refs });
      sys.evidence.set(e.id, claims);
      newEvidence.push(...claims);
      ev.read++;
    }
    for (const [eventId, relations] of relateBodies(refsOf)) { const m = readMarkerOf(sys, eventId); if (m) m.relations = relations; }
    refsOf.length = 0;
    ev.claims = newEvidence.filter((x) => x.predicate !== "read").length;
  }
  // Phase 6 backfill (pilot owner with the Brief page on): open cards whose newest message the shadow never read get
  // read now, so the page can write their sentences. Outside the evidence pass, which a quiet background run skips. Bounded per run and by the daily budget; newest cards first.
  if (deps.readBrief && (deps.briefBackfill ?? 0) > 0 && !failed && !reauth) {
    const todo = backfillCandidates(sys, new Set(briefRows.map((b) => b.eventId)), Date.parse(now()), deps.briefBackfill ?? 0, deps.briefBackfillOrder);
    // Release 113: a few at a time (briefBackfillAtOnce, default one), so a new user's first batch takes about a
    // minute instead of several (eachAtOnce); a connection that needs the user stops handing out more.
    const readingOf = deps.readBrief;
    await eachAtOnce(todo, deps.briefBackfillAtOnce ?? 1, () => reauth, async (e) => {
      let raw: string;
      try { raw = (await deps.adapter.fetchBody(e.providerRef.objectId)).body; } catch (err) { if (deps.adapter.isReauth(err)) { reauth = true; return; } briefFailed++; briefFailedWhy ??= `fetch ${briefWhy(err)}`; return; }
      // Everything after the fetch is inside the try: a worker never throws, so the others cannot be left reading
      // on their own after the run has ended (review of 113).
      try {
        const pack = new ContextPack("evidence", sys.packSeq.n++, sys.graph);
        const text = pack.pseudonymize(raw, [...e.meta.participants, deps.account.email]);
        raw = "";
        const b = await readingOf({ receivedOn: e.occurredAt.slice(0, 10), subject: pack.pseudonymize(e.meta.title, e.meta.participants), text }); if (b) { briefRows.push({ eventId: e.id, reading: b.reading, promptVersion: b.promptVersion, senderDomain: senderDomainOf(e.meta.author) }); if (b.usage) usage.push(b.usage); backfilled++; }
      } catch (err) { briefFailed++; briefFailedWhy ??= briefWhy(err); }
    });
  }
  sys.provider = new ReplayProvider(sys.session.tenantId, sys.session.userId, deps.account.email);
  if (!failed && !reauth) {
    sys.leases.renew(accountId, "gmail");
    nextCursor.verifiedAt = now(); nextCursor.verifiedUntil = new Date(Date.parse(now()) + (deps.leaseMs ?? LEASE_MS)).toISOString(); nextCursor.lastError = null; nextCursor.reauthRequired = false;
  }

  // 6. Persist, in ONE transaction: events first (ids assigned), then everything that names them, then the cursor.
  report({ stage: "saving" });
  const persisted = await deps.tx(async (store) => {
    let stored = 0;
    for (const { x, pe } of accepted) {
      const row = await store.appendEvent({ accountId, category: pe.category, event: incomingOf(x) });
      if (!row) continue; // stored by an earlier run (overlapping relist): its reading is that run's
      ids.toMemory.set(row.id, x.id); ids.toDurable.set(x.id, row.id); stored++;
    }
    const touched = new Set([...accepted.map((a) => a.x.id), ...toRead.events.map((e) => e.id), ...newVerdicts.keys()]);
    for (const memId of touched) {
      const durableId = ids.toDurable.get(memId);
      if (!durableId) continue;
      const e = sys.log.get(memId);
      if (e.meta.descriptor?.automated === true) {
        const verdict = sys.adjudications.get(memId);
        if (verdict) await store.saveReading({ eventId: durableId, revision: e.providerRef.revision, outcome: "ok", verdict, reader: "consequence.adjudicate@1", items: [] });
        continue;
      }
      const got = sys.items.get(memId);
      if (!got) continue;
      const items = toDurableItems(sys, got.items);
      await store.saveReading({ eventId: durableId, revision: got.revision, outcome: items ? got.outcome : "cannot_decide", verdict: null, reader: "comm.understand@1", items: items ?? [] });
    }
    for (const c of newEvidence) { const d = toDurableEvidence(c, ids); if (d) await store.saveEvidence(d); }
    const deleted = await store.markDeleted(accountId, pull.deletedObjectIds);
    await store.markProcessed(accepted.flatMap((a) => ids.toDurable.get(a.x.id) ?? []));
    await store.saveSource({ accountId, source: "gmail", cursor: nextCursor });
    if (deps.replyTimes) { try { waitingCounts = measureWaiting(sys, deps.replyTimes, Date.parse(now())); } catch { /* a measurement never fails a run */ } }
    const index = indexOf(sys, ids);
    await store.writeIndex(index);
    await store.saveModelSpend(usage);
    if (briefRows.length) {
      await store.saveBriefReadings?.(briefRows.flatMap((b) => { const id = ids.toDurable.get(b.eventId); return id ? [{ eventId: id, reading: b.reading, promptVersion: b.promptVersion }] : []; }));
      // Phase 2, measurement only: what the owner's rules would do to these readings. Nothing shown depends on it yet.
      const rules = (await store.loadMemoryRules?.()) ?? [];
      for (const b of briefRows) {
        const o = applyMemory({ tier: String(b.reading.tier), kind_of_thing: String(b.reading.kind_of_thing), stakes: String(b.reading.stakes), consequence_if_ignored: String(b.reading.consequence_if_ignored) }, b.senderDomain ?? "", rules);
        if (o.tier === "needs_owner") afterMemory.needsOwner++; else if (o.tier === "check") afterMemory.check++;
        if (o.heldByFloor) afterMemory.heldByFloor++; else if (o.ruleId) afterMemory.moved++;
        // Phase 3, measurement only: what this reading would do to closure and lapsing, against what the engine does.
        try { measureReading(sys, b.eventId, b.reading, Date.parse(now()), closure, deadlineFallback); } catch { /* a measurement never fails a run */ }
      }
    }
    if (lookups?.checked.length) await store.saveSentLookups?.(lookups.checked);
    const retention = failed ? 0 : await store.retentionSweep();
    return { stored, deleted: deleted.length, index, retention };
  });

  const log = deps.requestLog.slice(logStart);
  return {
    at: now(), outcome: pull.outcome, reauthRequired: reauth,
    cursor: { before: cursorBefore, after: pull.cursor },
    events: { pulled: pull.events.length, stored: persisted.stored, duplicates: duplicates + pull.stats.duplicatesDropped, deleted: persisted.deleted, replayed: built.report.ingested },
    readings, evidence: ev,
    model: { calls: usage.length, costUsd: usage.reduce((n, u) => n + u.costUsd, 0) },
    index: { situations: persisted.index.length, open: persisted.index.filter((s) => s.open).length },
    retention: persisted.retention, requests: log.length,
    verdicts: { pending: uncertainNotices(sys, sys.log.events).length, settled: readjudicated.length },
    sentLookups: { candidates: lookups?.candidates ?? 0, checked: lookups?.checked.length ?? 0, wrote: wrote.size, failed: lookups?.failed ?? 0 },
    ...(waitingCounts ? { waiting: waitingCounts } : {}),
    ...(deps.readBrief ? { brief: { read: briefRows.length, backfilled, failed: briefFailed, ...(briefFailedWhy ? { failedWhy: briefFailedWhy } : {}), needsOwner: briefRows.filter((b) => b.reading.tier === "needs_owner").length, check: briefRows.filter((b) => b.reading.tier === "check").length, afterMemory, closure, deadline: deadlineFallback } } : {}),
  };
}

/** The provider-neutral fields an event is stored with (same shape durable.ts snapshots). */
function incomingOf(e: XEvent): DurableEvent["event"] {
  const m = e.meta;
  return { tenantId: e.tenantId, userId: e.userId, source: e.source, type: e.type, providerRef: { ...e.providerRef }, occurredAt: e.occurredAt,
    meta: { author: m.author, participants: [...m.participants], title: m.title, ...(m.replyTo ? { replyTo: m.replyTo } : {}), tokens: [...m.tokens], links: [], attachmentNames: [...m.attachmentNames], ...(m.startsAt ? { startsAt: m.startsAt } : {}) } };
}

