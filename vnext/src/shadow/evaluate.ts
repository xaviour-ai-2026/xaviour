/**
 * Frozen-baseline evaluation (Phase 3A attention work). Re-runs the CURRENT pipeline over stored events with no
 * Gmail call and no body: bodies were never stored, so the model readings recorded at baseline time are re-injected
 * (asks, facts, answers) and everything else is re-derived: identity, sender class, notices, grouping, attention.
 * Reads the database, writes nothing to it. Limits of a body-less replay, stated in the output: the ask-omission
 * guard cannot fire (it needs the body), a message not understood at baseline stays not understood, and stored
 * commitments whose owner was neither the user nor the author are dropped (their party id cannot be re-resolved).
 */
import { explainAttention } from "../attention.ts";
import { automatedOptions } from "../capabilities.ts";
import { classifyAutomated, machineKey, senderOrg, settleUnclear } from "../consequence.ts";
import { ContextPack } from "../contextPack.ts";
import { processPending } from "../orchestrator.ts";
import { canvas } from "../projection.ts";
import type { ExtractOutput } from "../stubModel.ts";
import { createSystem } from "../system.ts";
import type { EvidenceItem } from "../evidence.ts";
import type { Attention, DerivedItem, Session, XEvent } from "../types.ts";
import { prepare, seedSelf, uncertainNotices, type Sender } from "./intake.ts";
import { PullProvider, ReadingCacheModel } from "./plumbing.ts";
import { assertSameId, type ModelUsageRow, type StoredEvent, type StoredItems } from "./store.ts";

export interface EvalRow { objectId: string; category: string; sender: Sender; automatedClass: string | null; families: string[]; groupKey: string | null; situationId: string; state: string; cause: string; attention: Attention; reason: string; kind: string }
export interface EvalResult {
  rows: EvalRow[];
  situations: { id: string; state: string; cause: string; attention: Attention; reason: string; kind: string; events: number }[];
  /** Situations by computed attention level, and by the reason for it. */
  attention: Record<Attention, number>; reasons: Record<string, number>;
  /** The same Situations with no body evidence at all, and those the evidence moved (Phase 3A-C before/after). */
  withoutEvidence: Record<Attention, number>; changedByEvidence: { situationId: string; from: Attention; to: Attention; reason: string }[];
  /** The model's header verdicts used in this run, by provider object id: a frozen corpus replays them without a call. */
  verdicts: Record<string, "consequential" | "low_value">;
  canvas: { status: string; needsYou: number; mustKnow: number };
  model: { adjudications: number; inputTokens: number; outputTokens: number; costUsd: number; extractionCalls: 0; strongCalls: 0 };
  notes: string[];
}

/** The baseline run added the user first, so its self party is "party-1" in every stored item. */
const BASELINE_SELF = "party-1";

export async function evaluateFrozen(opts: {
  session: Session; accountId: string; accountEmail: string; selfIdentities: string[]; now: string;
  /**
   * HYPOTHETICAL, evaluation only: treat mail from a confirmed further address as if its own mailbox were connected
   * and its Sent mail vouched for it. The stored data cannot prove that; the default (false) treats it as unproven.
   */
  assumeSecondMailboxConnected?: boolean;
  events: StoredEvent[]; items: StoredItems[];
  /** Phase 3A-C body evidence, by event id as stored. Empty: attention from headers and readings alone. */
  evidence?: EvidenceItem[];
  adjudicate?: (subject: string, org: string) => Promise<{ verdict: "consequential" | "low_value" | "unclear" | null; usage?: ModelUsageRow }>;
  /** Header verdicts recorded earlier, by provider object id. Used instead of asking the model (frozen-corpus replay). */
  verdicts?: Record<string, "consequential" | "low_value">;
  /** Present the evidence to Xaviour's rules through this reader (the A/B's Arm B); default: the per-Situation one. */
  evidenceReader?: (sys: import("../system.ts").Sys) => import("../evidence.ts").EvidenceReader;
  /** Called with the replayed system before the result is returned (offline A/B: context assembly). Read-only use. */
  inspect?: (sys: import("../system.ts").Sys) => Promise<void> | void;
}): Promise<EvalResult> {
  const { session } = opts;
  const sys = createSystem({ now: opts.now, session, selfIdentity: opts.accountEmail, accounts: [{ accountId: opts.accountId, source: "gmail" }] });
  seedSelf(sys, opts.accountEmail, opts.selfIdentities);
  const cache = new ReadingCacheModel(); sys.model = cache;
  const provider = new PullProvider(session.tenantId, session.userId, opts.accountEmail); sys.provider = provider;
  sys.leases.renew(opts.accountId, "gmail");
  const notes: string[] = [];
  // Stored readings are keyed by the baseline's event ids; ingestion order is the same, so ids line up. Checked below.
  const stored = new Map(opts.items.map((i) => [i.eventId, i]));
  const accepted: { e: XEvent; sender: Sender; category: string }[] = [];
  let dropped = 0, unread = 0;
  for (const s of opts.events) {
    const incoming = { ...s.event, userId: session.userId, meta: { ...s.event.meta } };
    if (opts.assumeSecondMailboxConnected && sys.graph.isSelf(incoming.meta.author)) incoming.type = "message.sent";
    const sender = prepare(sys, incoming, s.category);
    const r = sys.log.ingest(incoming);
    if (r.status !== "accepted") continue;
    assertSameId(s.id, r.event.id);
    accepted.push({ e: r.event, sender, category: s.category });
    if (sender === "automated") continue;
    const base = stored.get(r.event.id);
    const body = `[body not stored: ${r.event.providerRef.objectId}]`;
    provider.hold(r.event, body, []);
    if (!base || base.outcome !== "ok") { unread++; continue; } // not understood at baseline: no reading to re-inject, so still not understood
    const pack = new ContextPack("eval", sys.packSeq.n, sys.graph);
    const text = pack.pseudonymize(body, r.event.meta.participants);
    const selfToken = pack.tokenFor(sys.graph.selfId());
    const authorToken = pack.tokenFor(sys.graph.resolve(r.event.meta.author).id);
    const authorId = (base.items.find((i) => i.kind === "ask") as { from?: string } | undefined)?.from;
    const out: ExtractOutput = { asks: [], commitments: [], facts: [], answers: [], partyClaims: [] };
    for (const i of base.items as DerivedItem[]) {
      if (i.kind === "ask") out.asks.push({ topics: i.topics, what: i.what, dueStated: i.dueBasis === "stated" });
      else if (i.kind === "fact") out.facts.push({ topic: i.topic, text: i.text, value: i.value });
      else if (i.kind === "answer") out.answers.push(...i.topics);
      else if (i.kind === "commitment") {
        if (i.owner === BASELINE_SELF) out.commitments.push({ ownerToken: selfToken, topics: i.topics, what: i.what });
        else if (authorId && i.owner === authorId) out.commitments.push({ ownerToken: authorToken, topics: i.topics, what: i.what });
        else dropped++;
      }
    }
    cache.set(text, pack.tokens(), out);
  }
  if (dropped) notes.push(`${dropped} stored commitment(s) dropped: owner was a third party whose id cannot be re-resolved`);
  if (unread) notes.push(`${unread} message(s) not understood at baseline stay not understood (no body to re-read)`);
  notes.push("ask-omission guard inactive in this replay: it needs the body");

  const usage: ModelUsageRow[] = [];
  const uncertain = uncertainNotices(sys, accepted.map((a) => a.e));
  for (const e of uncertain) {
    const recorded = opts.verdicts?.[e.providerRef.objectId];
    if (recorded) { sys.adjudications.set(e.id, recorded); continue; }
    if (!opts.adjudicate) continue;
    const v = await opts.adjudicate(e.meta.title, senderOrg(e.meta.author));
    if (v.usage) usage.push(v.usage);
    const verdict = v.verdict === "unclear" ? settleUnclear(e.meta.title, e.meta.descriptor?.category as string | undefined) : v.verdict; // beta blocker 2, as the runner
    if (verdict) sys.adjudications.set(e.id, verdict);
  }
  notes.push(`${uncertain.length} automated notice(s) uncertain from the subject; ${[...sys.adjudications.values()].length} judged by the model`);
  const known = new Set(accepted.map((a) => a.e.id));
  for (const c of opts.evidence ?? []) if (known.has(c.eventId)) sys.evidence.set(c.eventId, [...(sys.evidence.get(c.eventId) ?? []), c]);
  if (opts.evidence?.length) notes.push(`${sys.evidence.size} event(s) carry body evidence (${opts.evidence.length} claims)`);
  if (opts.evidenceReader) sys.evidenceReader = opts.evidenceReader(sys);
  processPending(sys);

  const rows: EvalRow[] = accepted.map(({ e, sender, category }) => {
    const sit = sys.store.get(sys.correlator.situationOf(e.id)!);
    const v = sender === "automated" ? classifyAutomated(e.meta.title, automatedOptions(e)) : null;
    const items = sys.items.get(e.id)?.items ?? [];
    const families = items.flatMap((i) => (i.kind === "notice" ? i.families : []));
    return { objectId: e.providerRef.objectId, category, sender, automatedClass: v?.cls ?? null, families, groupKey: sender === "automated" ? machineKey(e.meta.author, e.meta.title) : null, situationId: sit.id, state: sit.state, cause: sit.stateCause, attention: explainAttention(sys, sit).level, reason: explainAttention(sys, sit).reason, kind: sit.kind };
  });
  const sits = sys.store.all(session).filter((s) => s.state !== "merged");
  const view = canvas(sys, session);
  // The same Situations with the evidence hidden from the rules: what the bodies changed.
  const saved = sys.evidenceReader;
  sys.evidenceReader = { name: "none", factsFor: () => [] };
  const before = new Map(sits.map((s) => [s.id, explainAttention(sys, s)]));
  sys.evidenceReader = saved;
  const withoutEvidence: Record<Attention, number> = { needs_you: 0, must_know: 0, not_fully_understood: 0, watching: 0, quiet: 0 };
  for (const l of before.values()) withoutEvidence[l.level]++;
  const changedByEvidence = sits.map((s) => ({ s, a: before.get(s.id)!, b: explainAttention(sys, s) })).filter((x) => x.a.level !== x.b.level).map((x) => ({ situationId: x.s.id, from: x.a.level, to: x.b.level, reason: x.b.reason }));
  const verdicts = Object.fromEntries(accepted.filter((a) => sys.adjudications.has(a.e.id)).map((a) => [a.e.providerRef.objectId, sys.adjudications.get(a.e.id)!]));
  if (opts.inspect) await opts.inspect(sys);
  const situations = sits.map((s) => ({ id: s.id, state: s.state, cause: s.stateCause, attention: explainAttention(sys, s).level, reason: explainAttention(sys, s).reason, kind: s.kind, events: sys.correlator.eventsOf(s.id).length }));
  const reasons: Record<string, number> = {};
  for (const s of situations) reasons[`${s.attention}:${s.reason}`] = (reasons[`${s.attention}:${s.reason}`] ?? 0) + 1;
  return {
    rows, canvas: { status: view.status, needsYou: view.needsYou, mustKnow: view.mustKnow },
    situations, attention: view.attention, reasons, withoutEvidence, changedByEvidence, verdicts,
    model: { adjudications: usage.length, inputTokens: usage.reduce((n, u) => n + u.inputTokens, 0), outputTokens: usage.reduce((n, u) => n + u.outputTokens, 0), costUsd: usage.reduce((n, u) => n + u.costUsd, 0), extractionCalls: 0, strongCalls: 0 },
    notes,
  };
}
