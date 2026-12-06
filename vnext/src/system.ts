/**
 * Wiring for the synthetic slice: builds every component in memory and exposes the few operations
 * a test or a walkthrough needs (sync, process, snapshot of durable state).
 * "Durable" here means "would be persisted in a real system". The fake provider, the ephemeral
 * draft store and context packs are deliberately outside it: they are the only places content lives.
 */
import { Correlator } from "./correlator.ts";
import { ItemStore } from "./derive.ts";
import { EventLog } from "./eventLog.ts";
import { FakeExecutor } from "./fakeExecutor.ts";
import { FakeProvider } from "./fakeProvider.ts";
import { Leases } from "./leases.ts";
import { SituationStore } from "./situationStore.ts";
import { StubModel } from "./stubModel.ts";
import { PartyGraph } from "./trust.ts";
import type { DecisionRecord, Marks, Proposal, Topic, Receipt, SendRecord, Session, Source, TrustElevation, TurnRecord } from "./types.ts";
import type { DeriveMarks } from "./derive.ts";
import type { EvidenceItem, EvidenceReader } from "./evidence.ts";
import type { LiveLife } from "./liveNow.ts";
import { unsolicitedEvents } from "./engagement.ts";
import { sameIncidentEvents } from "./incident.ts";
import type { SentHistory } from "./sentLookup.ts";
import { UserContext } from "./userContext.ts";
import { Clock, Ids } from "./util.ts";

/** Versioned proposals per Situation. A proposal id is stable; each change is a new version. */
export class ProposalStore {
  private rows: Proposal[] = [];
  add(p: Proposal): Proposal { this.rows.push(p); return p; }
  all(situationId: string): Proposal[] { return this.rows.filter((p) => p.situationId === situationId); }
  latest(situationId: string): Proposal | undefined { return this.all(situationId).at(-1); }
  get(id: string, version: number): Proposal | undefined { return this.rows.find((p) => p.id === id && p.version === version); }
  dump(): Proposal[] { return this.rows; }
}

/** Draft text awaiting review. Memory only, never part of durable state. */
export class EphemeralDrafts {
  private bodies = new Map<string, string>();
  private key = (p: { id: string; version: number }) => `${p.id}:v${p.version}`;
  set(p: { id: string; version: number }, body: string): void { this.bodies.set(this.key(p), body); }
  get(p: { id: string; version: number }): string | null { return this.bodies.get(this.key(p)) ?? null; }
  clear(): void { this.bodies.clear(); }
}

/** What the island needs from a Brief reading. Closed codes and ISO dates only; never a code value or text. */
export interface BriefTimely { tier: string; kindOfThing: string; stakes: string; timelyKind: string; timelyMoment: string | null; action?: string; deadline?: string | null; consequence?: string; settles?: string; confidence?: string }

export interface Sys {
  session: Session; ids: Ids; clock: Clock; log: EventLog; provider: FakeProvider; graph: PartyGraph;
  store: SituationStore; correlator: Correlator; items: ItemStore; model: StubModel; leases: Leases;
  executor: FakeExecutor; proposals: ProposalStore; drafts: EphemeralDrafts;
  turns: TurnRecord[]; receipts: Receipt[]; decisions: DecisionRecord[]; sends: SendRecord[];
  marks: Marks; elevations: TrustElevation[];
  accounts: { accountId: string; source: Source }[]; packSeq: { n: number };
  /** Verdicts for automated notices the header rules could not decide, by event id. Absent means "not judged yet". */
  adjudications: Map<string, "consequential" | "low_value">;
  /** Claims read from bodies (Phase 3A-C), by event id. Never an ask, a commitment or a decision: see src/evidence.ts. */
  evidence: Map<string, EvidenceItem[]>;
  /** How the evidence is presented to Xaviour's rules. Absent: the per-Situation reader in src/evidence.ts. */
  evidenceReader?: EvidenceReader;
  /** What the user confirmed through structured corrections (src/userContext.ts). Content-free. */
  userContext: UserContext;
  /** Live Now lifecycle per item (Situation, kind, expiry): expiry, verification lease, resolution (src/liveNow.ts). Content-free. */
  live: Map<string, LiveLife>;
  /**
   * Brief island (phase 4, 2026-11-16): the Brief shadow's reading of each event, closed codes only (migration 0024), by
   * in-memory event id. `island` is the pilot-owner switch; off or absent, nothing below changes anything.
   */
  brief?: Map<string, BriefTimely>;
  island?: boolean;
  /** The owner's live "Not relevant" rules (migration 0025), for the Brief page (Phase 6). Pilot owner only. */
  memoryRules?: { id: string; senderDomain: string; kind: string }[];
  /** Release 114: addresses the owner confirmed as "never wait" (lower case). Their cards rank first and no memory rule lowers them. */
  vip?: Set<string>;
  /**
   * Cached answers of the read-only Sent lookup, by address (src/sentLookup.ts). Absent: this build has no lookup (demo,
   * corpus, a database without migration 0022), so "established" rests on the synced mail alone, as before.
   */
  sentHistory?: SentHistory;
  /**
   * Matter reconciliation, first increment (2026-11-12). Off unless set: a bounce of the user's own request is put in
   * front of them (src/attention.ts) and shared explicit references join across threads (src/correlator.ts).
   * The same switch carries the first learning increment: "It was me" remembered for one incident (src/incident.ts),
   * "Xaviour got this right" and the reason list on "Xaviour got this wrong" (src/corrections.ts).
   */
  reconcile?: boolean;
}

export function createSystem(opts: { now: string; session: Session; selfIdentity: string; accounts: { accountId: string; source: Source }[]; reconcile?: boolean }): Sys {
  const ids = new Ids();
  const clock = new Clock(opts.now);
  const log = new EventLog(ids, clock);
  const provider = new FakeProvider(opts.session.tenantId, opts.session.userId, opts.selfIdentity);
  const graph = new PartyGraph(ids);
  const store = new SituationStore(ids, clock);
  const executor = new FakeExecutor(provider, ids, clock);
  opts.accounts.forEach((a) => executor.accounts.set(a.accountId, opts.session));
  const sends: SendRecord[] = [];
  const correlator = new Correlator(log, store, graph, ids, clock);
  correlator.referenceLinks = opts.reconcile === true;
  // Our own send coming back from the connector belongs with the message it answered, wherever that now lives.
  correlator.echoTarget = (objectId) => {
    const sent = sends.find((s) => s.messageId === objectId);
    return sent ? correlator.situationOf(sent.anchorEventId) : undefined;
  };
  return {
    session: opts.session, ids, clock, log, provider, graph, store, reconcile: opts.reconcile === true,
    correlator, items: new ItemStore(), model: new StubModel(),
    leases: new Leases(clock), executor, proposals: new ProposalStore(), drafts: new EphemeralDrafts(),
    turns: [], receipts: [], decisions: [], sends, accounts: opts.accounts, packSeq: { n: 0 },
    marks: { confirmedResolved: new Set(), ignoredAnswers: new Set(), retractedFacts: new Set(), readByUser: new Set() }, elevations: [], adjudications: new Map(), evidence: new Map(),
    userContext: new UserContext(), live: new Map(),
  };
}

/** The user's marks plus what the send ledger proves: together, the non-model evidence that something is settled. Plus
 *  the messages that are list mailings (src/engagement.ts): their call to action is owed to nobody. */
export function marksOf(sys: Sys): DeriveMarks {
  const sentCovered = new Map<string, Set<Topic>>();
  for (const s of sys.sends.filter((x) => x.status === "executed" && x.verified)) {
    for (const [itemId, topics] of Object.entries(s.acceptedTopics)) sentCovered.set(itemId, new Set([...(sentCovered.get(itemId) ?? []), ...topics]));
  }
  return { ...sys.marks, sentCovered, unsolicited: unsolicitedEvents(sys), sameIncident: sameIncidentEvents(sys) };
}

/**
 * Retention: derived facts share the lifecycle of their Situation. Purging a Situation retracts its
 * links and deletes every derived item of the events it held, plus its proposals' ephemeral text.
 */
export function purgeSituation(sys: Sys, situationId: string): number {
  return sys.items.deleteForEvents(sys.correlator.retractAll(situationId, "retention", "situation_purged"));
}

/**
 * One connector pass: every reachable account renews its lease and reports objects it has not
 * reported yet; an unreachable account loses its lease. Returns how many events were accepted.
 */
export function sync(sys: Sys): number {
  for (const a of sys.accounts) {
    // A source that needs re-authorization stays that way until the user reconnects it; a pass cannot renew it.
    const reauth = sys.leases.get(a.accountId)?.reauthRequired ?? false;
    if (reauth || sys.provider.down.has(a.accountId)) sys.leases.fail(a.accountId, a.source, reauth ? "reauth_required" : "unreachable", reauth);
    else sys.leases.renew(a.accountId, a.source);
  }
  let accepted = 0;
  for (const objectId of sys.provider.unreported()) if (sys.log.ingest(sys.provider.toEvent(objectId)).status === "accepted") accepted++;
  return accepted;
}

/** Everything a real deployment would persist. Used to prove that no raw content is stored. */
export function durableSnapshot(sys: Sys): Record<string, unknown> {
  return {
    events: sys.log.events, links: sys.correlator.links, merges: sys.correlator.merges, constraints: [...sys.correlator.cannotLink],
    items: sys.items.dump(), situations: sys.store.all(sys.session), proposals: sys.proposals.dump(), sends: sys.sends,
    decisions: sys.decisions, turns: sys.turns, receipts: sys.receipts, leases: sys.leases.all(),
    executor: { proposals: sys.executor.proposals, confirmations: sys.executor.confirmations, executions: sys.executor.executions },
    partySuggestions: sys.graph.suggestions, elevations: sys.elevations, userContext: sys.userContext.dump(), live: [...sys.live.entries()],
    marks: { confirmedResolved: [...sys.marks.confirmedResolved], ignoredAnswers: [...sys.marks.ignoredAnswers], retractedFacts: [...sys.marks.retractedFacts], readByUser: [...sys.marks.readByUser] },
  };
}
