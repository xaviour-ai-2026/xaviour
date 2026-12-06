/**
 * Phase 3A-VS offline A/B on the frozen 3A-C corpus. Nothing here touches Gmail, the database or production; the
 * only external call is the reasoning model, and every answer is recorded (keyed by model, temperature, token limit,
 * repetition and the exact context), so a re-run calls nothing.
 * The arms differ ONLY in the evidence reader and, for B, in how much context is sent. One builder makes every
 * context, with the same keys and the same record format (both readers' answers kept), so format is held constant:
 *   A   today's reader ("newest message wins" per Situation); full context: every message, every Xaviour item, the
 *       evidence records in force.
 *   N   null arm: A's context with a cosmetic change only (records and messages newest first, a renamed key). Its
 *       difference from A is the noise floor every other difference must clear (A/B method check).
 *   B2  compiled verified state (src/verified-state/compiler.ts); otherwise identical to A. Isolates the layer.
 *   B   compiled verified state with its "minimum current verified context": newest message, sources of records,
 *       open Xaviour items only.
 * Same corpus, same Xaviour engine and rules, same model (Haiku 4.5, temperature 0), same prompt, same questions.
 * The compiler supplies state; attention, CLEAR, asks, trust and everything else stay Xaviour's.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { estimateCostUsd } from "../../../apps/web/server/ai/budget.ts";
import { explainAttention } from "../attention.ts";
import { derive } from "../derive.ts";
import { latestInSituation, type EvidenceFact, type EvidenceReader } from "../evidence.ts";
import type { CorpusFile } from "../shadow/corpus.ts";
import { evaluateFrozen } from "../shadow/evaluate.ts";
import type { ModelBackend } from "../shadow/modelRouter.ts";
import { marksOf, type Sys } from "../system.ts";
import type { Attention } from "../types.ts";
import { compiledStateReader, compile, type CompiledState } from "./compiler.ts";

export type Arm = "A" | "N" | "B2" | "B";
export const ARMS: Arm[] = ["A", "N", "B2", "B"];

export const REASON_SYSTEM = `You review ONE situation from a person's mailbox, as prepared by their assistant. You get a short JSON context:
message subjects (numbers masked), what the assistant derived (requests, notices) and records read from message bodies
(CONFIRMED = two independent readers agreed; CANDIDATE = unconfirmed; SUPERSEDED = replaced by a later record).
Reply with ONLY a JSON object:
{"next_move_owner":"USER"|"OTHER"|"XAVIOUR"|"NONE"|"UNKNOWN","user_action_now":"yes"|"no"|"unknown","due":"YYYY-MM-DD"|null,"summary":"<one sentence, at most 120 characters, your own words>"}
next_move_owner: who has to act next for this matter to move on: the mailbox owner (USER), someone else (OTHER), the assistant (XAVIOUR), nobody (NONE), or UNKNOWN.
user_action_now: must the mailbox owner do something now? Use only the context. Do not guess: say "unknown".`;

export interface Answer { next_move_owner: "USER" | "OTHER" | "XAVIOUR" | "NONE" | "UNKNOWN"; user_action_now: "yes" | "no" | "unknown"; due: string | null; summary: string }
const OWNERS = ["USER", "OTHER", "XAVIOUR", "NONE", "UNKNOWN"];
export function parseAnswer(raw: string): Answer | null {
  const s = raw.indexOf("{"), e = raw.lastIndexOf("}");
  if (s < 0 || e <= s) return null;
  try {
    const j = JSON.parse(raw.slice(s, e + 1)) as Record<string, unknown>;
    if (!OWNERS.includes(j.next_move_owner as string) || !["yes", "no", "unknown"].includes(j.user_action_now as string)) return null;
    const due = typeof j.due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(j.due) ? j.due : null;
    const summary = typeof j.summary === "string" ? j.summary.slice(0, 160) : "";
    return { next_move_owner: j.next_move_owner as Answer["next_move_owner"], user_action_now: j.user_action_now as Answer["user_action_now"], due, summary };
  } catch { return null; }
}

/** What one Situation's context is made of, per arm: the text sent, and the counts the quality measures need. */
export interface SituationContext {
  situationId: string; level: Attention; reason: string; text: string;
  records: number; staleRecords: number; conflicted: number; provenance: { records: number; resolved: number };
}
const mask = (s: string) => s.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[ADDRESS]").replace(/\d{6,}/g, "[NUM]").slice(0, 120);

/**
 * The one context builder. `facts` are the arm's reader's records for the Situation; superseded ones are never sent.
 * `minimal` (arm B): newest message plus the records' sources, and open Xaviour items only. `cosmetic` (arm N): the
 * same content, newest first, one key renamed. A record is "stale" when the Situation holds a newer claim on the same
 * subject and predicate, judged from the stored claims for every arm alike.
 */
export function buildContext(sys: Sys, sitId: string, facts: EvidenceFact[], opts: { minimal?: boolean; cosmetic?: boolean } = {}): Omit<SituationContext, "situationId" | "level" | "reason"> {
  const records = facts.filter((f) => f.status !== "SUPERSEDED" && f.predicate !== "read");
  const events = sys.correlator.eventsOf(sitId);
  const sources = [...new Set(records.flatMap((f) => f.sourceIds))];
  const newest = [...events].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0]!;
  const shownIds = opts.minimal ? [newest.id, ...sources] : [...events.map((e) => e.id), ...sources];
  const ordered = [...new Set(shownIds)].map((id) => sys.log.get(id)).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  const ref = new Map(ordered.map((e, i) => [e.id, `e${i + 1}`]));
  const d = derive(sys.correlator, sys.items, sys.graph, sitId, marksOf(sys));
  const self = sys.graph.selfId();
  const asks = (opts.minimal ? d.openForUser.asks : d.asks).map((a) => ({ what: a.what, to: a.to === self ? "owner" : "other", status: a.status }));
  const commitments = (opts.minimal ? d.openForUser.commitments : d.commitments).map((c) => ({ what: c.what, by: c.owner === self ? "owner" : "other", status: c.status }));
  const notices = (opts.minimal ? d.openForUser.notices : d.notices).map((n) => ({ e: ref.get(n.eventId) ?? "earlier", families: n.families, status: n.status, demand: n.demand }));
  const recs = records.map((f) => ({ e: ref.get(f.eventId), p: f.predicate, v: f.value, s: f.status, d: f.readings.deterministic, m: f.readings.model, ...(f.sourceIds.length > 1 ? { also: f.sourceIds.slice(1).map((id) => ref.get(id)) } : {}), ...(f.validFrom ? { from: f.validFrom } : {}) }));
  const messages = ordered.map((e) => ({ e: ref.get(e.id), at: e.occurredAt.slice(0, 16), subject: mask(e.meta.title) }));
  const body = opts.cosmetic
    ? { messages: [...messages].reverse(), messageCount: events.length, derived: { asks, commitments, notices }, records: [...recs].reverse() }
    : { messages, messageCount: events.length, derived: { asks, commitments, notices }, facts: recs };
  const claims = events.flatMap((e) => sys.evidence.get(e.id) ?? []);
  const stale = records.filter((f) => claims.some((c) => c.subject === f.subject && c.predicate === f.predicate && c.observedAt > f.observedAt)).length;
  // Provenance is true by construction here (records come from stored claims; the compiler keeps their event ids), so
  // it is reported but never counted as an improvement. Xaviour's derived items carry no source reference in any arm.
  const resolved = records.filter((f) => f.sourceIds.every((id) => sys.log.events.some((e) => e.id === id)) && (sys.evidence.get(f.eventId) ?? []).some((c) => c.predicate === f.predicate && c.value === f.value)).length;
  return { text: JSON.stringify(body), records: records.length, staleRecords: stale, conflicted: records.filter((f) => f.status === "CONFLICTED").length, provenance: { records: records.length, resolved } };
}

export interface ArmRun {
  arm: Arm; levels: Record<Attention, number>; canvas: { status: string; needsYou: number; mustKnow: number };
  contexts: Map<string, SituationContext>;
  compiled?: { stats: CompiledState["stats"]; mergeLog: CompiledState["mergeLog"] };
}

/** One arm over the frozen corpus: the unchanged evaluation, with the arm's reader, and its contexts for `ids`. */
export async function runArm(corpus: CorpusFile, arm: Arm, ids: string[]): Promise<ArmRun> {
  const m = corpus.manifest;
  let state: CompiledState | undefined;
  let reader: EvidenceReader = latestInSituation;
  const contexts = new Map<string, SituationContext>();
  const result = await evaluateFrozen({
    session: { tenantId: m.tenantId, userId: m.userId }, accountId: m.accountId, accountEmail: corpus.accountEmail, selfIdentities: corpus.selfIdentities,
    now: m.replayAt, events: corpus.events, items: corpus.items, evidence: corpus.evidence, verdicts: corpus.verdicts,
    evidenceReader: (sys) => { if (arm === "B" || arm === "B2") { state = compile(sys); reader = compiledStateReader(state); } return reader; },
    inspect: (sys) => {
      for (const id of ids) {
        if (!sys.store.has(id)) continue;
        const l = explainAttention(sys, sys.store.get(id));
        const ctx = buildContext(sys, id, reader.factsFor(sys, id), { minimal: arm === "B", cosmetic: arm === "N" });
        contexts.set(id, { situationId: id, level: l.level, reason: l.reason, ...ctx });
      }
    },
  });
  return { arm, levels: result.attention, canvas: result.canvas, contexts, ...(state ? { compiled: { stats: state.stats, mergeLog: state.mergeLog } } : {}) };
}

export interface Reasoned { answer: Answer | null; inputTokens: number; outputTokens: number; latencyMs: number; costUsd: number; cached: boolean }
interface CacheEntry { text: string; inputTokens: number; outputTokens: number; latencyMs: number; modelId: string; temperature?: number; rep?: number }

/** The same question for every Situation of both arms. Recorded answers are re-used: a re-run calls nothing. */
export const REASON_SETTINGS = { temperature: 0, maxOutputTokens: 160 } as const;
export async function reason(backend: ModelBackend | null, cachePath: string, contexts: SituationContext[], spendCapUsd: number, modelId: string, rep = 1): Promise<Map<string, Reasoned>> {
  const cache: Record<string, CacheEntry> = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, "utf8")) : {};
  const out = new Map<string, Reasoned>();
  let spent = 0;
  for (const c of contexts) {
    const user = `Context:\n${c.text}`;
    // The key names the model the A/B is pinned to, so an offline replay finds the recorded answers.
    const key = createHash("sha256").update(`${modelId}\u0000t=${REASON_SETTINGS.temperature}\u0000max=${REASON_SETTINGS.maxOutputTokens}\u0000rep=${rep}\u0000${REASON_SYSTEM}\u0000${user}`).digest("hex");
    let hit = cache[key]; let cached = true;
    if (!hit) {
      if (!backend) throw new Error(`no recorded answer for ${c.situationId} and no model backend`);
      if (backend.modelIdFor("small") !== modelId) throw new Error(`the A/B is pinned to ${modelId}; the backend serves ${backend.modelIdFor("small")}`);
      if (spent > spendCapUsd) throw new Error(`A/B reasoning spend cap ${spendCapUsd} USD reached`);
      // Throttling (HTTP 429) is waited out with backoff, at most five tries; any other failure stops the run.
      let r: Awaited<ReturnType<ModelBackend["complete"]>> | undefined;
      for (let attempt = 0; !r; attempt++) {
        try { r = await backend.complete({ modelClass: "small", purpose: "verified_state.ab.reason", system: REASON_SYSTEM, user, ...REASON_SETTINGS }); }
        catch (e) {
          if ((e as { status?: number }).status !== 429 || attempt >= 4) throw e;
          await new Promise((res) => setTimeout(res, 2000 * 2 ** attempt));
        }
      }
      hit = { text: r.text, inputTokens: r.inputTokens, outputTokens: r.outputTokens, latencyMs: r.latencyMs, modelId: r.modelId, temperature: REASON_SETTINGS.temperature, rep };
      cache[key] = hit; cached = false;
      writeFileSync(cachePath, JSON.stringify(cache), { mode: 0o600 });
    }
    const costUsd = estimateCostUsd(hit.modelId, hit.inputTokens, hit.outputTokens);
    spent += cached ? 0 : costUsd;
    out.set(c.situationId, { answer: parseAnswer(hit.text), inputTokens: hit.inputTokens, outputTokens: hit.outputTokens, latencyMs: hit.latencyMs, costUsd, cached });
  }
  return out;
}

export interface Label { t: string; ideal: Attention; policy: Attention; action: "yes" | "no" | "unknown"; owner: string }
const SHOWN = new Set<Attention>(["needs_you", "must_know", "not_fully_understood"]);

/** Quality and efficiency of one arm against the key. Counts, not percentages: the sample is small. */
export function score(labels: Record<string, Label>, run: ArmRun, answers: Map<string, Reasoned>) {
  const ids = Object.keys(labels).filter((id) => run.contexts.has(id));
  const lv = (id: string) => run.contexts.get(id)!.level;
  const ans = (id: string) => answers.get(id)?.answer ?? null;
  const ctx = [...run.contexts.values()];
  const a = [...answers.values()];
  const scoredAction = ids.filter((id) => labels[id]!.action !== "unknown");
  const scoredOwner = ids.filter((id) => labels[id]!.owner !== "UNKNOWN");
  return {
    situations: ids.length,
    quality: {
      falseClear: ids.filter((id) => SHOWN.has(labels[id]!.ideal) && !SHOWN.has(lv(id))).length,
      missedActionsByLevel: ids.filter((id) => labels[id]!.action === "yes" && lv(id) !== "needs_you").length,
      falseNeedsYouByLevel: ids.filter((id) => labels[id]!.action === "no" && lv(id) === "needs_you").length,
      incorrectWatching: ids.filter((id) => lv(id) === "watching" && labels[id]!.ideal !== "watching").length,
      levelMatchesPolicy: ids.filter((id) => lv(id) === labels[id]!.policy).length,
      levelMatchesIdeal: ids.filter((id) => lv(id) === labels[id]!.ideal).length,
      reasoningActionCorrect: `${scoredAction.filter((id) => ans(id)?.user_action_now === labels[id]!.action).length}/${scoredAction.length}`,
      reasoningMissedAction: scoredAction.filter((id) => labels[id]!.action === "yes" && ans(id)?.user_action_now !== "yes").length,
      reasoningFalseAction: scoredAction.filter((id) => labels[id]!.action === "no" && ans(id)?.user_action_now === "yes").length,
      reasoningOwnerCorrect: `${scoredOwner.filter((id) => ans(id)?.next_move_owner === labels[id]!.owner).length}/${scoredOwner.length}`,
      unparsableAnswers: ids.filter((id) => !ans(id)).length,
      staleRecordsSent: ctx.reduce((n, c) => n + c.staleRecords, 0),
      conflictedInForce: ctx.reduce((n, c) => n + c.conflicted, 0),
      provenanceByConstruction: `${ctx.reduce((n, c) => n + c.provenance.resolved, 0)}/${ctx.reduce((n, c) => n + c.provenance.records, 0)}`,
      levelDiffersFromIdeal: ids.filter((id) => lv(id) !== labels[id]!.ideal).length,
    },
    efficiency: {
      modelCalls: a.length, strongModelCalls: 0, newCallsThisRun: a.filter((x) => !x.cached).length,
      inputTokens: a.reduce((n, x) => n + x.inputTokens, 0), outputTokens: a.reduce((n, x) => n + x.outputTokens, 0),
      costUsd: Number(a.reduce((n, x) => n + x.costUsd, 0).toFixed(5)), latencyMsTotal: a.reduce((n, x) => n + x.latencyMs, 0),
      contextChars: ctx.reduce((n, c) => n + c.text.length, 0), contextRecords: ctx.reduce((n, c) => n + c.records, 0),
    },
  };
}
