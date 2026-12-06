/**
 * ASK XAVIOUR — orchestrator. Every turn: route → retrieve → establish state →
 * answer → (optionally) propose an action. Deterministic first; Sonnet 5 only
 * for synthesis (state/history questions the cards can't answer) and for
 * drafting through the EXISTING drafter. Nothing here writes to Gmail; the only
 * mutations are the allowlisted store/preferences functions in `confirm`, run
 * ONLY when the user taps a confirmable action (the tap is the confirmation).
 *
 * Conversation state is tiny and explicit per conversationId: current target,
 * current thread, current draft, pending proposed actions. It expires; durable
 * learning still goes through decision memory (preferences.ts) with confirmation.
 */
import type { AskAction, AskActionKind, AskExchange, AskResponse, DraftState } from "@xaviour/core/schemas";
import { getAIProvider } from "../ai/AIProvider";
import type { GoogleAccountContext } from "../google/accountContext";
import type { AuthenticatedUser } from "../identity";
import { getPipelineEnv } from "../pipeline/env";
import { dispositionForMessage, getCachedDraft, getOrPrepareDraft, heldMessages, loadThreadsFor, reviseDraft } from "../pipeline/drafts";
import { decideDecision, getSnapshot, readState, sendNudge } from "../pipeline/store";
import type { Pseudonymizer } from "../pseudo/pseudonymizer";
import { createPseudoRun } from "../pseudo/runRegistry";
import { A, answerDetail, answerFind, answerLastContact, answerMissed, answerOwedByMe, answerRecall, answerReview, answerStateFromCards, answerTopic, answerUnanswered, answerWaiting, refineWithin, shortDate, synthesize, timeWindow, type Answer } from "./answer";
import { gatherFacts, type AskFacts } from "./context";
import { buildDirectory, planSource, route, type AskIntent, type AskSource, type AskTarget, type RouteResult } from "./resolve";
import { archiveSearch, queryTerms, type SearchResult } from "./search";
import { classifyTurn } from "./resolve";
import { gmailSearch } from "./gmailSearch";
import { evidenceTimeline, gmailUrl, pullThread } from "./thread";
import { answerAdvice, answerBrief, answerCompare, answerNewer, answerWhy, buildBrief, classifyFollowup, targetFromThread, type Brief } from "./brief";
import { confirmCreateEvent, scheduleTurn } from "./scheduleTurn";
import { requestedLanguage } from "../i18n/directive";
import type { Language } from "../../lib/i18n/locale";
import { recordLegacySpend, spendGate } from "../vnext/spendGuard";

/** A search that used the model to widen its terms: store that spend (spendGuard.ts). */
const noteSearchSpend = (user: AuthenticatedUser, sr: { usage?: { inputTokens: number; outputTokens: number; costUsd: number } }) =>
  sr.usage ? recordLegacySpend(user, "legacy.ask_expand", { modelId: getAIProvider().adjudicator?.modelId ?? "unknown", ...sr.usage }) : Promise.resolve();
export { peekObject } from "./peek";

/** What the user may confirm. Each maps to ONE existing function — no new capability. */
type PendingAction =
  | { kind: "draft_reply"; decisionId: string; override: boolean }
  | { kind: "draft_followup"; decisionId: string }
  | { kind: "tell_more"; question: string; target?: AskTarget }
  | { kind: "explain"; question: string; target?: AskTarget }
  | { kind: "ignore_once"; decisionId: string }
  | { kind: "keep_waiting"; waitingId?: string }
  | { kind: "open_thread"; threadId: string }
  | { kind: "resolve_card"; decisionId: string; withKey: string }
  | { kind: "snooze_card"; decisionId: string }
  | { kind: "nudge"; waitingId: string }
  | { kind: "ignore_sender"; email: string; reason: string }
  | { kind: "search_more"; question: string }
  | { kind: "see_all"; terms: string[] }
  /** A CREATE_CALENDAR_EVENT proposal already recorded by the engine; the tap confirms + executes it. */
  | { kind: "create_event"; proposalId: string };

/** The explicit conversation frame (v3): what follow-ups bind to. Snapshotted per exchange so history can be restored. */
interface Frame { target?: AskTarget; threadId?: string; subject?: string; object?: string; draftId?: string; prevObject?: string; lastAction?: string; lastSearch?: { terms: string[]; hits: SearchResult["hits"]; question: string } }
interface Session {
  target?: AskTarget;
  threadId?: string;
  subject?: string;
  /** Active object label when the focus is a thing rather than a person ("booking · Dinner 19:30"). */
  object?: string;
  draftId?: string;
  /** The object that was active before the current one — and the last action proposed. */
  prevObject?: string;
  lastAction?: string;
  /** The last successful archive search — follow-ups ("what about energy?", "when was the last one?") refine within it. */
  lastSearch?: { terms: string[]; hits: SearchResult["hits"]; question: string };
  /** The last turn presented candidates ("which one?") — object follow-ups must ask, not read the stale object. */
  choosing?: boolean;
  /** exchangeId → frame AFTER that turn (history rail restores it). */
  frames: Map<string, Frame>;
  /** action key → contract kind for the exchange being built. */
  kinds: Map<string, AskActionKind>;
  pending: Map<string, PendingAction>; // `${exchangeId}:${key}`
  lastAt: number;
}
const sessions = new Map<string, Session>();
const SESSION_TTL_MS = 30 * 60_000;
// Phase 2: conversation state is keyed per user (`tenant|user|conversation`) —
// one user's frames/pending actions can never be confirmed by another user.
const skey = (user: AuthenticatedUser, id: string) => `${user.tenantId}|${user.userId}|${id}`;
function session(user: AuthenticatedUser, id: string): Session {
  const key = skey(user, id);
  for (const [k, s] of sessions) if (Date.now() - s.lastAt > SESSION_TTL_MS) sessions.delete(k);
  let s = sessions.get(key);
  if (!s) { s = { pending: new Map(), kinds: new Map(), frames: new Map(), lastAt: Date.now() }; sessions.set(key, s); if (sessions.size > 20) sessions.delete(sessions.keys().next().value!); }
  s.lastAt = Date.now();
  return s;
}
/** Test/debug: forget a conversation (for this user). */
export function resetAskSession(user: AuthenticatedUser, id: string): void { sessions.delete(skey(user, id)); }

export interface AskTrace {
  route: AskIntent | "ambiguous" | "confirm" | "restore" | "open" | "error";
  /** v3 planner decision. */
  source?: AskSource;
  /** Turn classification against the active retrieval context. */
  turn?: string;
  /** Archive search scope/candidates when a search ran. */
  search?: { scope: string; candidates: number; top?: string; why?: string; confident: boolean; variants: string[] };
  /** Frame before → after, for the report. */
  frame?: { before: string; after: string };
  target?: string;
  matchedBy?: string;
  sources: string[];
  bedrock: boolean;
  usage?: { inputTokens: number; outputTokens: number; costUsd: number };
  latencyMs: number;
  note?: string;
  /** Brief stance for the object in focus (act | your_call | wait | nudge | nothing), when a brief was built. */
  stance?: string;
}
const traces = new Map<string, AskTrace>();
export function getAskTrace(exchangeId: string): AskTrace | undefined { return traces.get(exchangeId); }

let exchangeSeq = 0;
const newId = () => `ask-${Date.now().toString(36)}-${++exchangeSeq}`;

function exchange(exchangeId: string, userText: string, response: AskResponse, trace: AskTrace): AskExchange {
  const ex: AskExchange = { exchangeId, userText, response, at: new Date().toISOString() };
  traces.set(ex.exchangeId, trace);
  return ex;
}

/** Label + outcome copy for a confirmable action. The label says exactly what confirming does. Exported for tests. */
export function actionFor(kind: PendingAction["kind"], ctx: { name?: string; dispo?: string }): Pick<AskAction, "label" | "outcome"> {
  const t = A().actions;
  const copy: Record<PendingAction["kind"], [string, string]> = {
    draft_reply: [ctx.dispo === "reply_needed" ? t.reviewDraft : t.writeReply, t.draftOutcome], draft_followup: [t.followUp, t.followUpOutcome],
    tell_more: [t.tellMore, t.tellMoreOutcome], explain: [t.explain, t.explainOutcome], keep_waiting: [t.keepWatching, t.keepWatchingOutcome],
    ignore_once: [t.ignoreOnce, t.ignoreOnceOutcome], open_thread: [t.openThread, t.openThreadOutcome], resolve_card: [t.clear, t.clearOutcome(ctx.name)],
    snooze_card: [t.snooze, t.snoozeOutcome], nudge: [t.nudge, t.nudgeOutcome], search_more: [t.searchMore, t.searchMoreOutcome], see_all: [t.seeAll, t.seeAllOutcome],
    ignore_sender: [t.learn, t.learnOutcome(ctx.name)], create_event: [t.createEvent, t.createEventOutcome],
  };
  const [label, outcome] = copy[kind];
  return { label, outcome };
}

function propose(s: Session, exchangeId: string, key: string, action: PendingAction, ctx: { name?: string; dispo?: string } = {}): AskAction {
  s.pending.set(`${exchangeId}:${key}`, action);
  s.lastAction = action.kind;
  s.kinds.set(key, action.kind === "draft_reply" && ctx.dispo === "reply_needed" ? "review_draft" : action.kind === "draft_reply" && action.override ? "draft_anyway" : ACTION_KIND[action.kind]);
  return { key, ...actionFor(action.kind, ctx), confirmable: true };
}

/* ───────────────────────── main entry ───────────────────────── */

export async function ask(user: AuthenticatedUser, gctx: GoogleAccountContext, userText: string, conversationId = "default"): Promise<AskExchange> {
  const started = Date.now();
  const exId = newId(); // assigned up front so proposed actions are keyed to this exchange
  const snap = await getSnapshot(user, gctx);
  const { index } = readState(user);
  const s = session(user, conversationId);
  const before = frameLabel(s);
  const text = userText.trim().slice(0, 500);
  const r = route(text, { dir: buildDirectory(index, snap.people, snap.user.fullName), decisions: snap.decisions, waiting: snap.waiting, session: { target: s.target, hasDraft: !!s.draftId } });
  const source = planSource(r.intent, text, !!(s.target || s.threadId || s.object));
  const trace: AskTrace = { route: r.intent, source, target: r.target?.label, matchedBy: r.target?.matchedBy, sources: [], bedrock: false, latencyMs: 0 };
  const finish = (response: AskResponse, extra: Partial<AskTrace> = {}): AskExchange => {
    // Drafting turns carry their own usage (the drafter's budget) on a provisional meta — fold it into the trace.
    if (response.meta?.bedrock) { trace.bedrock = true; trace.usage = { inputTokens: response.meta.inputTokens ?? 0, outputTokens: response.meta.outputTokens ?? 0, costUsd: response.meta.costUsd ?? 0 }; }
    Object.assign(trace, extra, { latencyMs: Date.now() - started, frame: { before, after: frameLabel(s) } });
    response.meta = { route: trace.route, bedrock: trace.bedrock, sources: trace.sources, inputTokens: trace.usage?.inputTokens, outputTokens: trace.usage?.outputTokens, costUsd: trace.usage?.costUsd, latencyMs: trace.latencyMs };
    const ex = exchange(exId, text, finalize(response, s, s.kinds), trace);
    s.frames.set(exId, snapshotFrame(s));
    return ex;
  };
  s.kinds = new Map();
  const myEmail = snap.user.fullName;
  // The last sync's pseudonym run, or a fresh registry-scoped run for THIS user.
  const pseudo = readState(user).pseudo ?? createPseudoRun(user).pseudo;
  const render = (f: AskFacts, a: Answer, rr: RouteResult = r) => renderAnswer(s, exId, rr, f, a, text);
  const expand = getAIProvider().adjudicator?.complete ? getAIProvider().adjudicator! : null;
  const bodiesMap = () => new Map(heldMessages(user).map((m) => [m.id, m.bodyText]));

  try {
    // A mailbox-history question ("a complaint about Northgate…") is a search, not a person lookup: let Gmail disambiguate by content.
  if (r.ambiguous && (source === "topic_or_archive" || r.intent === "unknown" || r.intent === "recall")) { r.ambiguous = undefined; }
  if (r.ambiguous) {
      const first = r.ambiguous[0]!.label.split(/[\s,]+/)[0]!;
      return finish({
        lead: A().turn.whichName(first), prose: A().turn.knowPeople(r.ambiguous.length, first), grounding: "unknown",
        objects: r.ambiguous.map((t) => ({ kind: "person" as const, id: t.emails[0] ?? t.label, title: t.label, subtitle: t.domain ?? t.emails[0], prompt: text.replace(new RegExp(`@?${first}\\b`), t.label) })),
      }, { route: "ambiguous" });
    }

    // ── help after retrieval: follow-ups on the conversation in focus (Why? · Anything newer? · What would you do? · Compare · What happened?) ──
    // Only when nothing NEW is named: a named person/topic is a fresh lookup, never a read of the old object.
    const innerName = /\s@?[A-Z][A-Za-z'’-]{2,}/.test(text) || /@[a-z]/i.test(text); // "Compare with the previous email" names nothing new
    const fuRaw = classifyFollowup(text);
    // A follow-up-shaped question whose only capitalised word is its first ("Compare…", "Why…") names nothing — its stray "name" is not an entity.
    const namedNew = (!!r.unresolvedName && !(fuRaw && !innerName)) || (!!r.target && r.target.matchedBy !== "session" && innerName);
    const fu = (s.threadId || s.choosing) && !namedNew ? fuRaw : null;
    if (fu && s.choosing) {
      return finish({ lead: A().turn.whichOne, prose: A().turn.choosingProse, grounding: "unknown" }, { route: r.intent, note: `followup:${fu}:choosing` });
    }
    const objectState = !!s.threadId && !!s.object && !namedNew && (r.intent === "state" || r.intent === "history");
    if ((fu && (fu !== "brief" || s.object || !s.target)) || objectState) {
      const kind = fu ?? "brief";
      const b = await briefFor(user, gctx, s, snap, { model: kind !== "newer" });
      if (b) {
        trace.stance = b.stance;
        const a = kind === "why" ? answerWhy(b) : kind === "newer" ? answerNewer(b, index, s.lastSearch?.hits.find((h) => h.m.threadId === b.threadId)?.m.id) : kind === "advice" ? answerAdvice(b) : kind === "compare" ? answerCompare(b) : answerBrief(b);
        const res: AskResponse = { lead: a.lead, prose: a.prose, grounding: a.grounding, evidence: a.evidence.length ? a.evidence : undefined, objects: a.objects };
        if (kind !== "newer") attachBrief(s, exId, res, b);
        return finish(res, { sources: ["thread in focus", ...(b.card ? ["today"] : []), ...(b.waiting ? ["waiting"] : [])], route: r.intent, note: `followup:${kind}`, bedrock: b.modelled, usage: b.usage });
      }
    }

    // ── xaviour_state: Today / Review / Waiting — never a mailbox search ──
    if (source === "xaviour_state") {
      const f = await gatherFacts(undefined, { fetchBodies: false, myEmail, ctx: gctx, user });
      if (r.intent === "review") return finish(render(f, answerReview(f, snap.review.length)), { sources: ["today", "review", "waiting"] });
      if (r.intent === "unanswered") return finish(render(f, answerUnanswered(f)), { sources: f.sources });
      if (r.intent === "missed") return finish(render(f, answerMissed(f, snap.review.length)), { sources: f.sources });
      const fw = await gatherFacts(r.target, { fetchBodies: false, myEmail, ctx: gctx, user });
      return finish(render(fw, answerWaiting(fw)), { sources: fw.sources });
    }

    // ── turn classification: continue | refine | switch | clarify | back — decided BEFORE any retrieval, so old search terms never leak ──
    const turn = classifyTurn(text, { hasObject: !!(s.object || s.threadId || s.target), lastTerms: s.lastSearch?.terms ?? [], terms: queryTerms(text) });
    trace.turn = turn.kind;
    // switch: the active retrieval context is dropped NOW, whatever branch answers — nothing below may refine against it.
    if (turn.kind === "switch") s.lastSearch = undefined;
    if (turn.kind === "back") {
      // Restore the most recent earlier frame whose search/object mentions what was named; re-present it from stored results (no new search).
      const want = turn.backTerms.filter((t) => !["complaint", "search", "topic", "thing", "one"].includes(t));
      const frames = [...s.frames.entries()].reverse();
      const overlapOf = (fr: Frame) => want.filter((t) => fr.lastSearch?.terms.includes(t) || fr.lastSearch?.question.toLowerCase().includes(t) || fr.object?.toLowerCase().includes(t) || fr.subject?.toLowerCase().includes(t)).length;
      const ranked = frames.map(([id, fr]) => ({ id, fr, n: overlapOf(fr) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n); // most overlap, ties → most recent
      const hit = ranked[0] ? ([ranked[0].id, ranked[0].fr] as const) : undefined;
      if (hit) {
        const fr = hit[1];
        Object.assign(s, { target: fr.target, threadId: fr.threadId, subject: fr.subject, object: fr.object, draftId: fr.draftId, prevObject: s.object ?? s.subject, lastSearch: fr.lastSearch });
        if (fr.lastSearch) {
          const a = answerTopic(fr.lastSearch.question, { terms: fr.lastSearch.terms, variantsTried: [], hits: fr.lastSearch.hits, confident: true, scanned: 0, fields: ["gmail"] }, "topic", Date.now(), fr.lastSearch.terms.join(" "));
          a.lead = A().turn.backToTerms(fr.lastSearch.terms.join(" "), a.lead ?? "").trim();
          const f = await gatherFacts(undefined, { fetchBodies: false, myEmail, ctx: gctx, user }); f.threads = []; f.decisions = []; f.waiting = [];
          return finish(renderAnswer(s, exId, { ...r, intent: "topic", target: undefined }, f, a, text, { commit: true }), { sources: ["earlier turn (restored)"] });
        }
        return finish({ lead: A().turn.backTo(fr.object ?? fr.subject ?? fr.target?.label), prose: A().turn.askAnything, grounding: "known" }, { sources: ["earlier turn (restored)"] });
      }
      return finish({ lead: A().turn.noEarlierLead, prose: A().turn.noEarlierProse, grounding: "unknown" }, {});
    }
    if (turn.kind === "clarify" && !["waiting", "unanswered", "missed", "review", "draft", "revise", "action"].includes(r.intent)) {
      return finish({ lead: A().turn.clarifyLead, prose: A().turn.clarifyProse, grounding: "unknown" }, {});
    }
    // A refinement of the active search counts as a search turn whatever the surface intent ("It was about Careline…").
    const refineTurn = turn.kind === "refine" && !!s.lastSearch && !["draft", "revise", "action", "review", "waiting", "unanswered", "missed", "more", "detail"].includes(r.intent);

    // ── topic_or_archive: Gmail-native search; a weak result never borrows the active object ──
    if (r.intent === "topic" || (r.intent === "find" && !r.target) || r.intent === "recall" || refineTurn) {
      // "Do you remember a complaint about X?" without a time window is a mailbox search → Gmail below; the window-based recall stays for "my booking from last week".
      if (r.intent === "recall" && timeWindow(text)) {
        const a = answerRecall(text, index, heldMessages(user));
        if (a.threadId) { s.prevObject = s.object ?? s.subject; s.target = undefined; s.threadId = a.threadId; s.subject = a.objects?.[0]?.title; s.object = a.objects?.[0] ? `${a.objects[0].kind} · ${a.objects[0].title}` : undefined; }
        const f = await gatherFacts(undefined, { fetchBodies: false, myEmail, ctx: gctx, user }); f.threads = [];
        return finish(renderAnswer(s, exId, { ...r, target: undefined }, f, a, text, { commit: !!a.threadId }), { sources: ["index", a.threadId ? "held bodies" : ""].filter(Boolean) });
      }
      // switch: a fresh search — the previous search's terms are NOT carried; clear them so nothing refines against them by accident.
      if (turn.kind === "switch") s.lastSearch = undefined;
      // refine/continue ("what about energy?", "it was about Careline…") narrows the LAST search first; a fresh search only if that finds nothing.
      if (s.lastSearch && (turn.kind === "refine" || turn.kind === "continue")) {
        const newTerms = turn.terms.filter((t) => !s.lastSearch!.terms.includes(t));
        // First: does the refinement simply name one of the results we already have ("What about this Application Acknowledgement?")? Focus it — no new search.
        const within = newTerms.length ? refineWithin(s.lastSearch.hits, newTerms, bodiesMap()) : [];
        if (within.length) {
          const fake: SearchResult = { terms: [...s.lastSearch.terms, ...newTerms], variantsTried: [], hits: within, confident: true, scanned: s.lastSearch.hits.length, bedrock: false, fields: ["last results"] };
          const a = answerTopic(text, fake, "refine", Date.now(), `${s.lastSearch.terms.join(" ")} + ${newTerms.join(" ")}`);
          if (within.length === 1) { const h = within[0]!; a.lead = A().turn.thatOne(h.m.subject, h.m.fromName || h.m.fromEmail, h.m.receivedAt.slice(0, 10)); a.choose = false; }
          const f = await gatherFacts(undefined, { fetchBodies: false, myEmail, ctx: gctx, user }); f.threads = []; f.decisions = []; f.waiting = [];
          const res = renderAnswer(s, exId, { ...r, intent: "topic", target: undefined }, f, a, text, { commit: true });
          if (a.threadId) { s.threadId = a.threadId; s.subject = within[0]!.m.subject; s.object = `search · ${s.lastSearch.terms.join(" ")} + ${newTerms.join(" ")}`; s.lastSearch = { terms: fake.terms, hits: within, question: text }; s.choosing = false; }
          // Focused on ONE conversation → the assistant's brief for it (verdict, story, 1–3 actions).
          const b = within.length === 1 ? await briefFor(user, gctx, s, snap, { model: true }) : null;
          if (b) { trace.stance = b.stance; const ab = answerBrief(b, { prefix: a.lead }); res.lead = ab.lead; res.prose = ab.prose; res.evidence = ab.evidence; attachBrief(s, exId, res, b); }
          return finish(res, { sources: ["last results", ...(b ? ["thread in focus"] : [])], bedrock: !!b?.modelled, usage: b?.usage, search: { scope: `focus within last results: + ${newTerms.join(" ")}`, candidates: within.length, top: `${within[0]!.m.fromName || within[0]!.m.fromEmail} — ${within[0]!.m.subject}`, confident: true, variants: [] } });
        }
        const combined = [...s.lastSearch.terms, ...newTerms];
        const sr = await gmailSearch(index, combined.join(" "), { myEmail, bodies: bodiesMap(), ctx: gctx });
        if (sr.confident && newTerms.length) return finish(await topicAnswer(user, gctx, s, exId, r, sr, text, myEmail, "refine", combined.join(" + ")), searchTrace(sr, `refine within “${s.lastSearch.terms.join(" ")}”: + ${newTerms.join(" ")}`));
        if (newTerms.length) {
          const fresh = await gmailSearch(index, newTerms.join(" "), { myEmail, bodies: bodiesMap(), ctx: gctx });
          if (fresh.confident) return finish(await topicAnswer(user, gctx, s, exId, r, fresh, text, myEmail, "topic"), searchTrace(fresh, "whole index (fresh, refinement found nothing)"));
          return finish(await topicAnswer(user, gctx, s, exId, r, { ...fresh, terms: combined }, text, myEmail, "topic"), searchTrace(fresh, "refine + fresh: nothing confident"));
        }
      }
      const sr = await gmailSearch(index, text, { myEmail, bodies: bodiesMap(), ctx: gctx });
      return finish(await topicAnswer(user, gctx, s, exId, r, sr, text, myEmail, "topic"), searchTrace(sr, `gmail: ${sr.queries.map((x) => `${x.q} (${x.ids < 0 ? "skipped" : x.ids})`).join(" | ")}`));
    }

    // ── follow-ups over the last search: "when was the last one?", "was there a verification code?" ──
    // Only for genuine follow-ups: a question that NAMES something new is a fresh lookup, never a read of the old results.
    if (s.lastSearch && !r.target && !r.unresolvedName && (r.intent === "last_contact" || r.intent === "detail") && !s.object?.startsWith("reservation")) {
      const terms = queryTerms(text);
      const within = r.intent === "detail" ? refineWithin(s.lastSearch.hits, terms, bodiesMap()) : s.lastSearch.hits;
      const fake: SearchResult = { terms: r.intent === "detail" ? terms : s.lastSearch.terms, variantsTried: [], hits: within, confident: within.length > 0, scanned: s.lastSearch.hits.length, bedrock: false, fields: ["sender", "subject", "body"] };
      if (r.intent === "detail" && within.length === 0) {
        const f = await gatherFacts(undefined, { fetchBodies: false, myEmail, ctx: gctx, user }); f.threads = [];
        return finish(renderAnswer(s, exId, r, f, { lead: A().turn.noneAmong(terms.join(" "), s.lastSearch.terms.join(" ")), prose: A().turn.checked(s.lastSearch.hits.length), grounding: "known", evidence: [] }, text, { commit: false }), { sources: ["last search"] });
      }
      const a = answerTopic(text, fake, r.intent === "last_contact" ? "last_contact" : "refine", Date.now(), r.intent === "detail" ? `${s.lastSearch.terms.join(" ")} + ${terms.join(" ")}` : s.lastSearch.terms.join(" "));
      if (r.intent === "detail" && within.length) a.lead = A().turn.yesAmong(within.length, s.lastSearch.terms.join(" "), terms.join(" "), within[0]!.m.fromName || within[0]!.m.fromEmail, within[0]!.m.receivedAt.slice(0, 10));
      const f = await gatherFacts(undefined, { fetchBodies: false, myEmail, ctx: gctx, user }); f.threads = []; f.decisions = []; f.waiting = [];
      const res = renderAnswer(s, exId, { ...r, target: undefined }, f, a, text, { commit: true });
      if (a.seeAll) { res.resultCard ??= { label: A().turn.search, detail: s.lastSearch.terms.join(" "), actions: [] }; res.resultCard.actions.push(propose(s, exId, "all", { kind: "see_all", terms: fake.terms })); }
      return finish(res, { sources: ["last search"], search: { scope: `within last search “${s.lastSearch.terms.join(" ")}”`, candidates: within.length, top: within[0] ? `${within[0].m.fromName || within[0].m.fromEmail} — ${within[0].m.subject}` : undefined, confident: within.length > 0, variants: [] } });
    }

    // ── person_or_org when nobody resolved: the archive decides, not the active context ──
    if (!r.target && r.unresolvedName && (source === "person_or_org" || r.intent === "find")) {
      // A proper noun has no useful synonyms — Stage A only (expansion would return "invoice"/"ltd"-style noise). Search the full name phrase words.
      // Search the whole question's terms (typos allowed) over sender + subject — "Northgte hospital" must still find Northgate Hospital.
      const sr = await gmailSearch(index, text, { myEmail, ctx: gctx });
      const derived = deriveTarget(sr, r.unresolvedName);
      if (sr.confident && derived) {
        trace.target = derived.label; trace.matchedBy = "archive";
        r.target = derived; r.unresolvedName = undefined; // fall through to the normal intent handlers below
        trace.search = searchTrace(sr, "whole index: sender · subject").search;
      } else if (sr.confident && sr.hits.length) {
        // Matches exist but not as a sender (e.g. a subject acronym) — answer from the search itself, in the asked shape.
        return finish(await topicAnswer(user, gctx, s, exId, r, sr, text, myEmail, r.intent === "last_contact" ? "last_contact" : "topic"), searchTrace(sr, "whole index: sender · subject"));
      } else {
        return finish(await topicAnswer(user, gctx, s, exId, r, sr, text, myEmail, "topic"), searchTrace(sr, "whole index: sender · subject"));
      }
    }

    switch (r.intent) {
      case "waiting": { const f = await gatherFacts(r.target, { fetchBodies: false, myEmail, ctx: gctx, user }); return finish(render(f, answerWaiting(f)), { sources: f.sources }); }
      case "unanswered": { const f = await gatherFacts(undefined, { fetchBodies: false, myEmail, ctx: gctx, user }); return finish(render(f, answerUnanswered(f)), { sources: f.sources }); }
      case "owed_by_me": { const f = await gatherFacts(r.target, { fetchBodies: true, myEmail, ctx: gctx, user }); return finish(render(f, answerOwedByMe(f)), { sources: f.sources }); }
      case "last_contact": { const f = await gatherFacts(r.target, { fetchBodies: false, myEmail, ctx: gctx, user }); return finish(render(f, answerLastContact(f)), { sources: f.sources }); }
      case "find": { const f = await gatherFacts(r.target, { fetchBodies: false, myEmail, ctx: gctx, user }); return finish(render(f, answerFind(f)), { sources: f.sources }); }
      case "missed": case "review": { const f = await gatherFacts(undefined, { fetchBodies: false, myEmail, ctx: gctx, user }); return finish(render(f, answerMissed(f, snap.review.length)), { sources: f.sources }); }
      case "detail": case "more": {
        // Operates on the active thread/object: fetch its bodies (bounded) and read, no model. An object in focus wins over a person.
        const objectFocus = !r.target && !!s.object && !!s.threadId;
        const f = await gatherFacts(objectFocus ? undefined : (r.target ?? s.target), { fetchBodies: true, myEmail, ctx: gctx, user });
        if (objectFocus) f.threads = [];
        if (!r.target && s.threadId && !f.threads.some((t) => t.threadId === s.threadId)) await pullThread(gctx, f, s.threadId, myEmail, user);
        const a = r.intent === "detail" ? answerDetail(text, f, s.threadId) : evidenceTimeline(f, s.threadId);
        const res = renderAnswer(s, exId, r, f, a, text);
        if (r.intent === "more" && getAIProvider().adjudicator?.complete && a.evidence.length) { res.resultCard ??= { label: s.target?.label ?? s.object ?? A().turn.thread, detail: "", actions: [] }; res.resultCard.actions.unshift(propose(s, exId, "explain", { kind: "explain", question: text, target: r.target ?? s.target })); }
        return finish(res, { sources: f.sources });
      }
      case "revise": return finish(await reviseTurn(user, gctx, s, r), {});
      case "draft": { if (!r.target && s.threadId) r.target = targetFromThread(index, s.threadId); return finish(await draftTurn(user, gctx, s, exId, r, myEmail, requestedLanguage(text)), {}); }
      case "action": return finish(await actionTurn(user, gctx, s, exId, r, text, snap), {});
      case "schedule": { if (r.target) s.target = r.target; return finish(await scheduleTurn(user, gctx, r, text, myEmail, (key, proposalId) => propose(s, exId, key, { kind: "create_event", proposalId })), { sources: ["calendar"] }); }
      case "state": case "history": case "unknown": {
        if (!r.target) {
          if (r.intent === "unknown") {
            // Retrieval-first: any plausible mail-history question searches the archive; the generic hint only when there is nothing to search for.
            if (queryTerms(text).length === 0) return finish({ prose: A().turn.hint, grounding: "unknown" });
            const sr = await gmailSearch(index, text, { myEmail, bodies: bodiesMap(), ctx: gctx });
            return finish(await topicAnswer(user, gctx, s, exId, { ...r, intent: "topic" }, sr, text, myEmail, "topic"), { ...searchTrace(sr, `gmail (retrieval-first): ${sr.queries.map((x) => `${x.q} (${x.ids < 0 ? "skipped" : x.ids})`).join(" | ")}`), route: "topic" });
          }
          const f = await gatherFacts(undefined, { fetchBodies: false, myEmail, ctx: gctx, user });
          return finish(render(f, answerMissed(f, snap.review.length)), { sources: f.sources, route: "missed" });
        }
        const f = await gatherFacts(r.target, { fetchBodies: true, myEmail, ctx: gctx, user });
        const yesNo = /^(did|is|has|was|were|do|does|have|are|can|could|will)\b/i.test(text);
        const fromCards = r.intent === "state" || r.intent === "unknown" ? answerStateFromCards(f) : null;
        // Zero-cost path: the cards answer a generic state question, and a yes/no too when reconciliation already settled it (inference is labelled).
        if (fromCards && (!yesNo || f.decisions.some((d) => d.reconciled))) return finish(render(f, fromCards), { sources: f.sources });
        const syn = await synthesizeTurn(user, gctx, text, f, pseudo, r.intent);
        if (syn.answer) return finish(render(f, syn.answer), { sources: f.sources, bedrock: true, usage: syn.usage });
        if (fromCards) return finish(render(f, { ...fromCards, prose: `${fromCards.prose}${syn.note ? ` ${syn.note}` : ""}` }), { sources: f.sources, note: syn.reason });
        return finish(render(f, fallbackFromFacts(f, syn.note)), { sources: f.sources, note: syn.reason });
      }
    }
    return finish({ prose: A().turn.didntCatch, grounding: "unknown" });
  } catch (e) {
    // Last-resort fallback: never erase the frame, say what happened, keep the previous answer usable.
    // The exception text stays in the trace — an internal message must never reach the answer.
    const msg = e instanceof Error ? e.message : String(e);
    return finish({ lead: A().turn.errorLead, prose: A().turn.errorProse(source === "topic_or_archive"), grounding: "unknown" }, { route: "error", note: msg });
  }
}

/** Trace helper for a search. */
function searchTrace(sr: SearchResult, scope: string): Partial<AskTrace> {
  const top = sr.hits[0];
  return { search: { scope, candidates: sr.hits.length, top: top ? `${top.m.fromName || top.m.fromEmail} — ${top.m.subject}` : undefined, why: top?.why.join(", "), confident: sr.confident, variants: sr.variantsTried }, bedrock: sr.bedrock, usage: sr.usage, sources: ["archive"] };
}

/** The brief for the conversation in focus. `model` = the story may use ONE bounded synthesis call (focus/open/ask turns, never plain search hits). */
async function briefFor(user: AuthenticatedUser, gctx: GoogleAccountContext, s: Session, snap: Awaited<ReturnType<typeof getSnapshot>>, opts: { model: boolean }): Promise<Brief | null> {
  if (!s.threadId) return null;
  const { index, pseudo } = readState(user);
  const prov = getAIProvider().adjudicator;
  const mayModel = opts.model && prov?.complete ? (await spendGate(user)).ok : false;
  try { return await buildBrief({ ctx: gctx, threadId: s.threadId, index, decisions: snap.decisions, waiting: snap.waiting, myEmail: snap.user.fullName, user, model: mayModel && prov?.complete ? { provider: prov, pseudo: pseudo ?? createPseudoRun(user).pseudo } : null }); } catch { return null; }
}
/** The brief's 1–3 actions → the existing confirmable actions (same PendingAction kinds, same confirm path). Replaces any search-only card. */
function attachBrief(s: Session, exId: string, res: AskResponse, b: Brief, label?: string): void {
  const withKey = b.card ? (b.card.decisionId.startsWith("act-") ? "resolved" : b.card.primary?.key ?? "recommended") : "recommended";
  const actions = b.actions.map((k): AskAction | null =>
    k === "draft_reply" ? (b.decisionId ? propose(s, exId, "draft", { kind: "draft_reply", decisionId: b.decisionId, override: b.stance === "your_call" }, { dispo: b.dispo?.disposition }) : null)
    : k === "draft_followup" ? (b.decisionId ? propose(s, exId, "followup", { kind: "draft_followup", decisionId: b.decisionId }) : null)
    : k === "keep_waiting" ? propose(s, exId, "keep", { kind: "keep_waiting", waitingId: b.waitingId })
    : k === "nudge" ? (b.waitingId ? propose(s, exId, "nudge", { kind: "nudge", waitingId: b.waitingId }) : null)
    : k === "resolve_card" ? (b.card ? propose(s, exId, "clear", { kind: "resolve_card", decisionId: b.card.decisionId, withKey }, { name: b.card.company ?? b.card.person.name }) : null)
    : propose(s, exId, "open", { kind: "open_thread", threadId: b.threadId })).filter((x): x is AskAction => !!x);
  res.resultCard = { label: label ?? b.who, detail: b.subject, actions };
}

/** A confident SENDER-side hit (name / acronym / mailbox / domain) becomes a target for the normal person handlers. */
function deriveTarget(sr: SearchResult, label: string): AskTarget | undefined {
  const senderHits = sr.hits.filter((h) => h.origScore >= 4 && h.why.some((w) => /^(sender name|acronym|mailbox|domain)[^(]*$|in sender$/.test(w)));
  if (senderHits.length === 0) return undefined;
  // Only senders that match as well as the best one on the user's terms (same coverage) — "Northgate Hospital" must not drag in "Compass Hospitality".
  const best = senderHits[0]!;
  const peers = senderHits.filter((h) => h.matched.length >= best.matched.length && h.origScore >= best.origScore * 0.6);
  const emails = [...new Set(peers.map((h) => h.m.fromEmail.toLowerCase()))].slice(0, 6);
  const domains = [...new Set(emails.map((e) => e.split("@")[1]))];
  const top = best.m;
  return { label: top.fromName && top.fromName.length > 1 ? top.fromName : label, emails, domain: domains.length === 1 ? domains[0] : undefined, matchedBy: "domain" };
}

/** Topic/archive answer → response; a confident result becomes the active object, a weak one leaves the frame alone and offers a broader search. */
async function topicAnswer(user: AuthenticatedUser, gctx: GoogleAccountContext, s: Session, exId: string, r: RouteResult, sr: SearchResult, text: string, myEmail: string, mode: "topic" | "last_contact" | "refine" | "all", label?: string): Promise<AskResponse> {
  const a = answerTopic(text, sr, mode, Date.now(), label);
  const f = await gatherFacts(undefined, { fetchBodies: false, myEmail, ctx: gctx, user }); f.threads = []; f.decisions = []; f.waiting = [];
  const res = renderAnswer(s, exId, { ...r, target: undefined }, f, a, text, { commit: sr.confident && !a.choose });
  s.choosing = !!a.choose;
  if (sr.confident && a.threadId && !a.choose) { s.prevObject = s.object ?? s.subject; s.target = undefined; s.threadId = a.threadId; s.subject = sr.hits[0]!.m.subject; s.object = `search · ${label ?? sr.terms.join(" ")}`; }
  // Candidates (several plausible / partial) keep the search for refinement but do not replace the active object until one is chosen.
  if (sr.hits.length && (sr.confident || a.choose)) s.lastSearch = { terms: sr.terms, hits: sr.hits, question: text };
  if (!sr.confident) { res.resultCard = { label: A().turn.search, detail: sr.terms.join(" "), actions: [propose(s, exId, "wider", { kind: "search_more", question: text })] }; }
  else if (a.threadId && !a.choose && mode !== "all") {
    // The best match is in focus now → say what it means for the user (deterministic stance, no model on a plain search hit) and offer what fits.
    const b = await briefFor(user, gctx, s, await getSnapshot(user, gctx), { model: false });
    if (b) { res.prose = `${res.prose} ${b.verdict}${b.stance !== "nothing" && b.why[0] ? ` ${b.why[0].replace(/\.?$/, ".")}` : ""}`.trim(); attachBrief(s, exId, res, b, "Search"); }
    if (a.seeAll) { res.resultCard ??= { label: A().turn.search, detail: label ?? sr.terms.join(" "), actions: [] }; res.resultCard.actions.push(propose(s, exId, "all", { kind: "see_all", terms: sr.terms })); }
  }
  else if (a.seeAll && mode !== "all") { res.resultCard ??= { label: A().turn.search, detail: label ?? sr.terms.join(" "), actions: [] }; res.resultCard.actions.push(propose(s, exId, "all", { kind: "see_all", terms: sr.terms })); }
  return res;
}

/** The one sentence a user sees when synthesis can't run — never configuration, provider or model detail. */
const NO_MORE_DETAIL = () => A().turn.noMoreDetail;
/** Synthesis with the configured provider; `unavailable` when none. `reason` is internal (trace/log), `note` is the only user-visible text. */
async function synthesizeTurn(user: AuthenticatedUser, gctx: GoogleAccountContext, question: string, f: AskFacts, pseudo: Pseudonymizer, intent: AskIntent) {
  const provider = getAIProvider().adjudicator;
  if (!provider?.complete) return { outcome: "unavailable" as const, reason: "no_completion_provider", note: NO_MORE_DETAIL(), usage: undefined, answer: undefined };
  const gate = await spendGate(user);
  if (!gate.ok) return { outcome: "unavailable" as const, reason: `spend_${gate.reason}`, note: NO_MORE_DETAIL(), usage: undefined, answer: undefined };
  if (f.threads.length === 0 && f.waiting.length === 0 && f.decisions.length === 0 && !f.person) return { outcome: "unavailable" as const, reason: "no communication found", note: NO_MORE_DETAIL(), usage: undefined, answer: undefined };
  // AI usage lands in THIS user's experience ledger.
  const env = await getPipelineEnv(user, gctx.account.id).catch(() => null);
  const res = await synthesize(question, f, provider, pseudo, { route: intent, record: env?.ledger.recordAI });
  await recordLegacySpend(user, "legacy.ask", { modelId: res.modelId, inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, costUsd: res.costUsd, latencyMs: res.latencyMs });
  return { outcome: res.outcome, reason: res.note, note: res.answer ? undefined : NO_MORE_DETAIL(), usage: { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, costUsd: res.costUsd }, answer: res.answer };
}

/** No model and no card: say what IS known (thread list) without inventing a story. `note` is user-facing copy only — never an internal reason. */
function fallbackFromFacts(f: AskFacts, note?: string): Answer {
  const c = A().turn;
  if (f.threads.length === 0) return { prose: c.noCommunication(f.target?.label), grounding: "known", evidence: [] };
  const t = f.threads[0]!; const m = t.messages[0]!;
  return { prose: `${c.latestFrom(f.target?.label, t.subject, m.from, m.at.slice(0, 10))}${f.threads.length > 1 ? c.moreOnRecord(f.threads.length - 1) : ""} ${note ?? c.cantSayMore}`, grounding: "known", evidence: f.threads.slice(0, 4).map((x) => ({ label: x.subject, detail: `${x.messages[0]!.from} · ${x.lastAt.slice(0, 10)}` })), suggest: "open_thread", threadId: t.threadId };
}

/** Turn an Answer into a response: prose, evidence, a compact result card with the suggested action; update the session focus. */
function renderAnswer(s: Session, exId: string, r: RouteResult, f: AskFacts, a: Answer, text: string, opts: { commit?: boolean } = {}): AskResponse {
  // Frame rule (v3): only a SUCCESSFUL resolution moves the focus; unknown answers leave the previous object in place.
  const commit = opts.commit ?? a.grounding !== "unknown";
  if (commit && r.target) { if (s.target && s.target.label !== r.target.label) { s.draftId = undefined; s.prevObject = s.object ?? s.subject ?? s.target.label; } s.target = r.target; s.object = undefined; s.lastSearch = undefined; s.choosing = false; } // a new person releases the old draft + search context
  if (commit && a.threadId) s.threadId = a.threadId;
  // Synthesized answers (history/state) carry no objects of their own — show the person and the conversations they rest on.
  const threadObjects = f.threads.slice(0, 2).map((t) => ({ kind: "thread" as const, id: t.threadId, title: t.subject || A().common.noSubject, subtitle: `${t.messages[0]?.from ?? ""} · ${t.lastAt.slice(0, 10)}`, threadId: t.threadId }));
  const personObject = f.person ? [{ kind: "person" as const, id: f.person.personId, title: f.person.name, subtitle: [f.person.company, f.person.messageCount ? A().common.messages(f.person.messageCount) : undefined].filter(Boolean).join(" · ") || f.person.role, meta: f.person.lastSeenAt ? [A().common.last(shortDate(f.person.lastSeenAt))] : undefined }] : [];
  const objects = a.objects?.length ? a.objects.slice(0, 6) : (r.intent === "history" || r.intent === "state") && (f.person || f.threads.length) ? [...personObject, ...threadObjects] : undefined;
  const response: AskResponse = { lead: a.lead, prose: a.prose, grounding: a.grounding, evidence: a.evidence.length ? a.evidence : undefined, objects };
  const actions: AskAction[] = [];
  const thread = f.threads.find((t) => t.threadId === a.threadId);
  if (commit && thread) { s.subject = thread.subject; s.object = undefined; }
  // Proactive: a card that later evidence resolved can be cleared from Today (existing decideDecision, still confirmed by the tap).
  const resolvedCard = a.clearable ? f.decisions.find((d) => d.sourceRef.providerConversationId === a.threadId && d.state !== "decided") : undefined;
  if (resolvedCard) actions.push(propose(s, exId, "clear", { kind: "resolve_card", decisionId: resolvedCard.decisionId, withKey: resolvedCard.decisionId.startsWith("act-") ? "resolved" : resolvedCard.primary?.key ?? "recommended" }, { name: resolvedCard.company ?? resolvedCard.person.name }));
  const latestInbound = thread?.messages.find((m) => !m.mine);
  const decisionId = thread?.decisionId ?? (latestInbound ? `d-${latestInbound.id}` : undefined);
  // Locked (2026-08-19): reply_needed → "Review draft" (on demand, cached); uncertain → "Write a reply" (explicit); never proactive.
  const dispo = f.decisions.find((d) => d.decisionId === decisionId)?.replyDisposition?.disposition;
  if (a.suggest === "draft_reply" && decisionId) actions.push(propose(s, exId, "draft", { kind: "draft_reply", decisionId, override: false }, { dispo }));
  if (a.suggest === "keep_waiting" || a.suggest === "draft_followup") actions.push(propose(s, exId, "keep", { kind: "keep_waiting", waitingId: thread?.waitingId }));
  if ((a.suggest === "draft_followup" || a.suggest === "keep_waiting") && decisionId) actions.push(propose(s, exId, "followup", { kind: "draft_followup", decisionId }));
  // Retrieval-first: "Tell me more" expands deterministic evidence; the model is a separate, explicit step.
  if (a.suggest === "tell_more" && (thread || a.threadId || f.threads.length)) actions.push(propose(s, exId, "more", { kind: "tell_more", question: text, target: r.target }));
  // Silence is valid: "Open in Gmail" only when the answer points at one concrete message/thread.
  if (a.threadId && a.suggest === "open_thread") actions.push(propose(s, exId, "open", { kind: "open_thread", threadId: a.threadId }));
  if (a.suggest === "search_more") actions.push(propose(s, exId, "wider", { kind: "search_more", question: text }));
  if (actions.length) response.resultCard = { label: r.target?.label ?? labelFor(r.intent), detail: thread ? thread.subject : "", actions };
  return response;
}
const labelFor = (i: AskIntent) => A().intents[i];
/** PendingAction kind → allowlisted contract kind (what the UI may render). */
const ACTION_KIND: Record<PendingAction["kind"], AskActionKind> = { draft_reply: "write_draft", draft_followup: "follow_up", tell_more: "tell_more", explain: "explain", keep_waiting: "keep_watching", open_thread: "open_original", resolve_card: "clear_decision", snooze_card: "snooze", nudge: "remind", ignore_sender: "learn_rule", ignore_once: "dismiss_once", search_more: "ask", see_all: "ask", create_event: "create_event" };
const frameLabel = (s: Frame) => [s.target?.label, s.object ?? s.subject, s.draftId ? "draft" : undefined].filter(Boolean).join(" · ") || "—";
const snapshotFrame = (s: Session): Frame => ({ target: s.target, threadId: s.threadId, subject: s.subject, object: s.object, draftId: s.draftId, prevObject: s.prevObject, lastAction: s.lastAction, lastSearch: s.lastSearch });
/** Mirror the card's actions into the typed contract + attach the active state. Called on every response. */
function finalize(response: AskResponse, s: Session, kinds: Map<string, AskActionKind>): AskResponse {
  if (response.resultCard?.actions.length) response.suggestedActions = response.resultCard.actions.slice(0, 4).map((a) => ({ ...a, kind: kinds.get(a.key) ?? "ask" }));
  response.state = { person: s.target?.label, threadId: s.threadId, subject: s.subject, object: s.object, draftId: s.draftId };
  return response;
}

/* ───────────────────────── drafting turns (existing drafter) ───────────────────────── */

function draftResponse(d: DraftState, who: string, lead: string): AskResponse {
  const meta = d.usage ? { route: "draft", bedrock: d.usage.inputTokens > 0, sources: ["drafter"], inputTokens: d.usage.inputTokens, outputTokens: d.usage.outputTokens, costUsd: d.usage.costUsd, latencyMs: d.usage.latencyMs } : undefined;
  const t = A().draft;
  if (d.status === "ready" && d.body) return { lead: `${lead}.`, prose: d.intent ?? "", grounding: "known", draft: { decisionId: d.decisionId, subject: d.subject ?? null, body: d.body, intent: d.intent, revisions: d.revisions }, objects: [{ kind: "draft", id: d.decisionId, title: t.draftTo(who), subtitle: d.revisions ? t.revision(d.revisions) : t.prepared }], meta };
  // d.note is product copy by construction (pipeline/drafts.ts); the fallback names no internal state either.
  return { prose: d.note ?? t.couldNot(who), grounding: "unknown", meta };
}

async function draftTurn(user: AuthenticatedUser, gctx: GoogleAccountContext, s: Session, exId: string, r: RouteResult, myEmail: string, language: Language | null = null): Promise<AskResponse> {
  const t = A().draft;
  if (!r.target) return { prose: t.whoTo, grounding: "unknown" };
  s.target = r.target;
  const f = await gatherFacts(r.target, { fetchBodies: true, myEmail, ctx: gctx, user });
  // The thread to answer: the conversation in focus if it belongs to the target, else their newest thread with an inbound message.
  const thread = f.threads.find((t) => t.threadId === s.threadId && t.messages.some((m) => !m.mine)) ?? f.threads.find((t) => t.messages.some((m) => !m.mine));
  const latest = thread?.messages.find((m) => !m.mine);
  if (!thread || !latest) return { prose: t.noMessage(r.target.label), grounding: "known" };
  s.threadId = thread.threadId; s.subject = thread.subject; s.object = undefined;
  const decisionId = thread.decisionId ?? `d-${latest.id}`;
  if (!heldMessages(user).some((m) => m.id === latest.id)) await loadThreadsFor(gctx, [latest.id], myEmail, user);
  const card = readState(user).snapshot?.decisions.find((d) => d.decisionId === decisionId);
  const dispo = card?.replyDisposition ?? (await dispositionForMessage(gctx, decisionId, user)) ?? undefined;
  if (dispo && (dispo.disposition === "waiting" || dispo.disposition === "no_reply_needed") && !r.force) {
    const reason = dispo.why[0] ? ` — ${dispo.why[0].replace(/\.$/, "").replace(/^They /, "they ")}` : "";
    const why = dispo.disposition === "waiting" ? t.theyOwe(reason) : t.nothingNeeds(reason);
    const anyway = { ...propose(s, exId, "anyway", { kind: "draft_reply", decisionId, override: true }), label: A().actions.writeAnyway };
    return { lead: dispo.disposition === "waiting" ? t.notYetLead : t.notNeededLead, prose: t.stillCan(why), grounding: "known", resultCard: { label: r.target.label, detail: thread.subject, actions: [anyway] } };
  }
  const cached = getCachedDraft(decisionId, user)?.status === "ready";
  const d = await getOrPrepareDraft(gctx, decisionId, { overrideGate: r.force, language }, user);
  if (d.status === "ready") s.draftId = decisionId;
  const res = draftResponse(d, r.target.label, cached ? t.cached(r.target.label) : t.fresh(r.target.label));
  if (cached && res.meta) res.meta = { ...res.meta, bedrock: false, sources: ["drafter:cached"] }; // no new model call this turn
  return res;
}

async function reviseTurn(user: AuthenticatedUser, gctx: GoogleAccountContext, s: Session, r: RouteResult): Promise<AskResponse> {
  if (!s.draftId) return { prose: A().draft.noDraft, grounding: "unknown" };
  const d = await reviseDraft(gctx, s.draftId, r.instruction ?? "", user);
  return draftResponse(d, s.target?.label ?? A().common.them, A().draft.revised);
}

/* ───────────────────────── action requests (propose → confirm) ───────────────────────── */

async function actionTurn(user: AuthenticatedUser, gctx: GoogleAccountContext, s: Session, exId: string, r: RouteResult, text: string, snap: Awaited<ReturnType<typeof getSnapshot>>): Promise<AskResponse> {
  const t = r.target ?? s.target;
  if (r.target) s.target = r.target; // an explicit name moves the conversation's focus, as any other turn does
  const f = t ? await gatherFacts(t, { fetchBodies: false, myEmail: snap.user.fullName, ctx: gctx, user }) : undefined;
  const card = f?.decisions.filter((d) => d.state !== "decided").sort((a, b) => b.sourceRef.receivedAt.localeCompare(a.sourceRef.receivedAt))[0] ?? (s.threadId ? snap.decisions.find((d) => d.sourceRef.providerConversationId === s.threadId && d.state !== "decided") : undefined);
  const w = f?.waiting.find((x) => x.direction === "owed_to_you" && x.state !== "resolved");
  const wrap = (prose: string, detail: string, actions: AskAction[]): AskResponse => ({ prose, grounding: "known", resultCard: { label: t?.label ?? A().turn.action, detail, actions } });
  const c = A().act;
  if (/\b(ignore|mute|stop showing|never show|quiet)\b/i.test(text)) {
    const email = card?.sourceRef.sender ?? t?.emails[0];
    if (!email) return { prose: c.whichSender, grounding: "unknown" };
    // Durable learning must be a distinct, explicit choice from a one-off dismissal.
    const once = card ? [propose(s, exId, "once", { kind: "ignore_once", decisionId: card.decisionId })] : [];
    return wrap(c.ignoreChoice(card?.headline, email), email, [...once, propose(s, exId, "learn", { kind: "ignore_sender", email, reason: `Asked via Ask Xaviour: "${text.slice(0, 120)}"` }, { name: t?.label ?? email })]);
  }
  if (/\b(clear|dismiss|resolve|close|done|handled|mark)\b/i.test(text) && card) {
    const withKey = card.decisionId.startsWith("act-") ? "resolved" : card.primary?.key ?? card.recommendedAction?.title ?? "recommended";
    return wrap(c.clearConfirm(card.headline), card.headline, [propose(s, exId, "resolve", { kind: "resolve_card", decisionId: card.decisionId, withKey }, { name: card.company ?? card.person.name })]);
  }
  if (/\bsnooze\b/i.test(text) && card) return wrap(c.snoozeConfirm(card.headline), card.headline, [propose(s, exId, "snooze", { kind: "snooze_card", decisionId: card.decisionId })]);
  if (/\b(nudge|follow(ed)? up|chase)\b/i.test(text) && w) return wrap(c.nudgeConfirm(w.subject, w.counterpart.name), w.subject, [propose(s, exId, "nudge", { kind: "nudge", waitingId: w.waitingId }), ...(f?.threads.find((x) => x.waitingId === w.waitingId)?.messages.find((m) => !m.mine) ? [propose(s, exId, "followup", { kind: "draft_followup", decisionId: `d-${f!.threads.find((x) => x.waitingId === w.waitingId)!.messages.find((m) => !m.mine)!.id}` })] : [])]);
  if (/\bkeep waiting\b/i.test(text)) return { prose: c.keepWaiting, grounding: "known" };
  return { prose: t ? c.nothingFor(t.label) : c.tellWhat, grounding: "known" };
}

/* ───────────────────────── confirmation ───────────────────────── */

/** The user tapped a confirmable action: run exactly the allowlisted function it names. */
export async function confirmAsk(user: AuthenticatedUser, gctx: GoogleAccountContext, conversationId: string, exchangeId: string, key: string): Promise<AskExchange> {
  const started = Date.now();
  const exId = newId();
  const s = session(user, conversationId);
  const act = s.pending.get(`${exchangeId}:${key}`);
  const trace: AskTrace = { route: "confirm", sources: [], bedrock: false, latencyMs: 0 };
  s.kinds = new Map();
  const done = (userText: string, response: AskResponse, extra: Partial<AskTrace> = {}) => { Object.assign(trace, extra, { latencyMs: Date.now() - started }); response.meta = { route: "confirm", bedrock: trace.bedrock, sources: trace.sources, costUsd: trace.usage?.costUsd, inputTokens: trace.usage?.inputTokens, outputTokens: trace.usage?.outputTokens, latencyMs: trace.latencyMs }; const ex = exchange(exId, userText, finalize(response, s, s.kinds), trace); s.frames.set(exId, snapshotFrame(s)); return ex; };
  const c = A().confirm;
  if (!act) return done("(confirm)", { prose: c.expired, grounding: "unknown" });
  s.lastAction = act.kind;
  s.pending.delete(`${exchangeId}:${key}`);
  const label = actionFor(act.kind, {}).label;
  const snap = await getSnapshot(user, gctx);
  switch (act.kind) {
    case "draft_reply": case "draft_followup": {
      const d = await getOrPrepareDraft(gctx, act.decisionId, { overrideGate: act.kind === "draft_followup" || act.override }, user);
      if (d.status === "ready") s.draftId = act.decisionId;
      const who = s.target?.label ?? (s.threadId ? targetFromThread(readState(user).index, s.threadId)?.label : undefined) ?? A().common.them; // object focus: the thread's sender
      return done(label, draftResponse(d, who, act.kind === "draft_followup" ? A().draft.followup : A().draft.fresh(who)), { sources: ["drafter"], bedrock: !!d.usage && d.usage.inputTokens > 0, usage: d.usage ? { inputTokens: d.usage.inputTokens, outputTokens: d.usage.outputTokens, costUsd: d.usage.costUsd } : undefined });
    }
    case "tell_more": {
      // Retrieval-first: lay out what is held (who said what, when) — no model. "Explain it" is the explicit next step.
      const f = await gatherFacts(act.target ?? s.target, { fetchBodies: true, myEmail: snap.user.fullName, ctx: gctx, user });
      const a = evidenceTimeline(f, s.threadId);
      const res = renderAnswer(s, exId, { intent: "state", target: act.target ?? s.target, force: false }, f, a, act.question);
      if (getAIProvider().adjudicator?.complete && a.evidence.length) { res.resultCard ??= { label: (act.target ?? s.target)?.label ?? A().turn.thread, detail: "", actions: [] }; res.resultCard.actions.unshift(propose(s, exId, "explain", { kind: "explain", question: act.question, target: act.target ?? s.target })); }
      return done(label, res, { sources: f.sources });
    }
    case "explain": {
      const f = await gatherFacts(act.target ?? s.target, { fetchBodies: true, myEmail: snap.user.fullName, ctx: gctx, user });
      const syn = await synthesizeTurn(user, gctx, act.question, f, readState(user).pseudo ?? createPseudoRun(user).pseudo, "state");
      const a = syn.answer ?? fallbackFromFacts(f, syn.note);
      return done(label, renderAnswer(s, exId, { intent: "state", target: act.target ?? s.target, force: false }, f, a, act.question), { sources: f.sources, bedrock: !!syn.answer, usage: syn.usage, note: syn.reason });
    }
    case "ignore_once": { const d = decideDecision(user, act.decisionId, act.decisionId.startsWith("act-") ? "ignored" : "dismissed"); return done(label, { lead: c.dismissedLead, prose: c.dismissedProse(d.headline), grounding: "known" }); }
    case "keep_waiting": return done(label, { prose: c.keepWatching, grounding: "known" });
    case "open_thread": return done(label, { prose: c.openHere(gmailUrl(act.threadId)), grounding: "known" });
    case "resolve_card": { const d = decideDecision(user, act.decisionId, act.withKey); return done(label, { prose: c.resolved(d.headline), grounding: "known" }); }
    case "snooze_card": { const d = decideDecision(user, act.decisionId, "snoozed"); return done(label, { prose: c.snoozed(d.headline), grounding: "known" }); }
    case "nudge": { const w = sendNudge(user, act.waitingId); return done(label, { prose: c.nudged(w.subject), grounding: "known" }); }
    case "search_more": {
      const { index } = readState(user);
      const env = await getPipelineEnv(user, gctx.account.id).catch(() => null);
      const sr = await archiveSearch(index, act.question, { bodies: new Map(heldMessages(user).map((m) => [m.id, m.bodyText])), expand: (await spendGate(user)).ok && getAIProvider().adjudicator?.complete ? getAIProvider().adjudicator! : null, fields: ["sender", "subject", "body"], record: env?.ledger.recordAI });
      await noteSearchSpend(user, sr);
      // Broader = accept the best weak candidates as "possible" rather than confident; still never silently substitute.
      const loose = { ...sr, confident: sr.hits.length > 0 && (sr.hits[0]?.origScore ?? 0) >= 2 };
      const res = await topicAnswer(user, gctx, s, exId, { intent: "topic", force: false }, loose, act.question, snap.user.fullName, "topic");
      if (loose.confident && !sr.confident) { res.lead = c.possible(sr.terms.join(" ")); res.grounding = "inferred"; }
      return done(label, res, searchTrace(sr, "whole index: sender · mailbox · domain · subject · held bodies (broad)"));
    }
    case "see_all": {
      const { index } = readState(user);
      const sr = await gmailSearch(index, act.terms.join(" "), { myEmail: snap.user.fullName, ctx: gctx });
      return done(label, await topicAnswer(user, gctx, s, exId, { intent: "topic", force: false }, sr, act.terms.join(" "), snap.user.fullName, "all"), searchTrace(sr, "whole index (see all)"));
    }
    case "ignore_sender": { const env = await getPipelineEnv(user, gctx.account.id); const rule = env.prefs.addRule({ target: { kind: "sender", value: act.email }, verdict: "prefer_quiet", reason: act.reason, source: "ask_confirmed" }); return done(label, { lead: c.learnedLead, prose: c.learnedProse(act.email, rule.ruleId), grounding: "known" }); }
    case "create_event": {
      // The tap IS the confirmation: recorded as a single-use confirmation row,
      // then the same authorization pipeline every action goes through.
      const res = await confirmCreateEvent(user, act.proposalId);
      return done(label, res, { sources: ["calendar"] });
    }
  }
}

/* ───────────────────────── history rail: restore a turn's context ───────────────────────── */

/** The user tapped an earlier turn: put its frame back so follow-ups bind to what that answer was about. */
export async function restoreAsk(user: AuthenticatedUser, conversationId: string, exchangeId: string): Promise<AskExchange> {
  const s = session(user, conversationId);
  const fr = s.frames.get(exchangeId);
  const exId = newId(); s.kinds = new Map();
  const trace: AskTrace = { route: "restore", sources: [], bedrock: false, latencyMs: 0 };
  if (!fr) { const ex = exchange(exId, "(back)", finalize({ lead: A().restore.cantLead, prose: A().restore.cantProse, grounding: "unknown" }, s, s.kinds), trace); return ex; }
  Object.assign(s, { target: fr.target, threadId: fr.threadId, subject: fr.subject, object: fr.object, draftId: fr.draftId, prevObject: fr.prevObject });
  const label = frameLabel(fr);
  const ex = exchange(exId, "(back)", finalize({ lead: A().restore.backTo(label === "—" ? undefined : label), prose: A().restore.prose, grounding: "known" }, s, s.kinds), trace);
  s.frames.set(exId, snapshotFrame(s));
  return ex;
}

/* ───────────────────────── object cards: bounded quick context (existing readers only) ───────────────────────── */

/** Tapping an object card: a short, bounded quick-context answer for it, and it becomes the active object. */
export async function openObject(user: AuthenticatedUser, gctx: GoogleAccountContext, conversationId: string, kind: string, id: string): Promise<AskExchange> {
  const started = Date.now();
  const s = session(user, conversationId);
  const exId = newId(); s.kinds = new Map();
  const snap = await getSnapshot(user, gctx);
  const { index } = readState(user);
  const myEmail = snap.user.fullName;
  const trace: AskTrace = { route: "open", sources: ["object"], bedrock: false, latencyMs: 0 };
  const done = (userText: string, response: AskResponse) => { trace.latencyMs = Date.now() - started; response.meta = { route: "open", bedrock: trace.bedrock, sources: trace.sources, costUsd: trace.usage?.costUsd, inputTokens: trace.usage?.inputTokens, outputTokens: trace.usage?.outputTokens, latencyMs: trace.latencyMs }; const ex = exchange(exId, userText, finalize(response, s, s.kinds), trace); s.frames.set(exId, snapshotFrame(s)); return ex; };
  const focus = (threadId: string | undefined, subject: string | undefined, object: string | undefined, target?: AskTarget) => { s.prevObject = s.object ?? s.subject; if (target) s.target = target; s.threadId = threadId; s.subject = subject; s.object = object; s.choosing = false; };
  // Opened conversation → the assistant's brief (verdict, story, 1–3 actions); falls back to the given answer when no brief can be built.
  const briefed = async (userText: string, fallback: () => AskResponse, prefix?: string) => {
    const b = await briefFor(user, gctx, s, snap, { model: true });
    if (!b) return done(userText, fallback());
    trace.stance = b.stance; trace.bedrock = b.modelled; if (b.usage) trace.usage = b.usage; trace.sources.push("thread in focus");
    const a = answerBrief(b, { prefix });
    const res: AskResponse = { lead: a.lead, prose: a.prose, grounding: a.grounding, evidence: a.evidence, objects: a.objects };
    attachBrief(s, exId, res, b);
    return done(userText, res);
  };
  const o = A().open; const c = A().common;
  switch (kind) {
    case "person": {
      const p = snap.people.find((x) => x.personId === id) ?? snap.people.find((x) => x.email?.toLowerCase() === id.toLowerCase());
      const target: AskTarget | undefined = p ? { label: p.name, emails: p.email ? [p.email.toLowerCase()] : [], domain: p.domain, personId: p.personId, matchedBy: "person" } : id.includes("@") ? { label: id, emails: [id.toLowerCase()], matchedBy: "sender" } : undefined;
      if (!target) return done("(open)", { lead: o.noPersonLead, prose: o.noPersonProse, grounding: "unknown" });
      const f = await gatherFacts(target, { fetchBodies: false, myEmail, ctx: gctx, user });
      focus(f.threads[0]?.threadId, f.threads[0]?.subject, undefined, target);
      const facts = p ? [p.trustLabel, p.cadence?.description, ...(p.facts ?? []).slice(0, 3).map((x) => `${x.label}: ${x.value}`)].filter(Boolean) as string[] : [];
      const a: Answer = { lead: `${target.label}${p?.company ? ` — ${p.company}` : ""}.`, prose: [p?.narrative, facts.join(" · ")].filter(Boolean).join("\n"), objects: [...(f.waiting.slice(0, 2).map((w) => ({ kind: "waiting" as const, id: w.waitingId, title: w.subject, subtitle: w.direction === "owed_to_you" ? c.theyOweYou : c.youOweThem, threadId: w.sourceRef.providerConversationId }))), ...f.threads.slice(0, 4).map((t) => ({ kind: "thread" as const, id: t.threadId, title: t.subject || c.noSubject, subtitle: `${t.messages[0]?.from ?? ""} · ${t.lastAt.slice(0, 10)}`, threadId: t.threadId }))], grounding: "known", evidence: [], threadId: f.threads[0]?.threadId };
      return done(`(open ${target.label})`, renderAnswer(s, exId, { intent: "history", target, force: false }, f, a, target.label));
    }
    case "waiting": {
      const w = snap.waiting.find((x) => x.waitingId === id);
      if (!w) return done("(open)", { lead: o.noWaitingLead, prose: o.noWaitingProse, grounding: "unknown" });
      const f = await gatherFacts(undefined, { fetchBodies: false, myEmail, ctx: gctx, user }); f.waiting = [w];
      focus(w.sourceRef.providerConversationId, w.subject, `waiting · ${w.subject}`);
      await pullThread(gctx, f, w.sourceRef.providerConversationId, myEmail, user);
      return briefed(`(open ${w.subject})`, () => renderAnswer(s, exId, { intent: "waiting", force: false }, f, answerWaiting(f), w.subject));
    }
    case "decision": {
      const d = snap.decisions.find((x) => x.decisionId === id);
      if (!d) return done("(open)", { lead: o.noCardLead, prose: o.noCardProse, grounding: "unknown" });
      const f = await gatherFacts(undefined, { fetchBodies: false, myEmail, ctx: gctx, user }); f.decisions = [d];
      focus(d.sourceRef.providerConversationId, d.headline, `today · ${d.headline}`);
      await pullThread(gctx, f, d.sourceRef.providerConversationId, myEmail, user);
      const a: Answer = { lead: d.lead ?? d.headline, prose: [d.narrative, d.context, ...(d.reasons ?? []).slice(0, 2).map((x) => `${x.title}: ${x.detail}`)].filter(Boolean).join("\n"), objects: [{ kind: "decision", id: d.decisionId, title: d.headline, subtitle: d.company ?? d.person.name, meta: [c.state(d.state), d.replyDisposition?.disposition ? c.dispo(d.replyDisposition.disposition) : ""].filter(Boolean), threadId: d.sourceRef.providerConversationId }], grounding: "known", evidence: (d.facts ?? []).map((x) => ({ label: x.label, detail: x.value })), threadId: d.sourceRef.providerConversationId, suggest: d.replyDisposition?.disposition === "reply_needed" || d.replyDisposition?.disposition === "uncertain" ? "draft_reply" : "open_thread", clearable: !!d.reconciled && d.state !== "decided" };
      return briefed(`(open ${d.headline})`, () => renderAnswer(s, exId, { intent: "state", force: false }, f, a, d.headline), `${d.headline}.`);
    }
    default: { // thread / message / reservation / event: the conversation's messages, who/when + excerpt, open original
      const msg = index.find((m) => m.id === id);
      const threadId = msg?.threadId ?? id;
      const f = await gatherFacts(undefined, { fetchBodies: false, myEmail, ctx: gctx, user }); f.threads = [];
      await pullThread(gctx, f, threadId, myEmail, user);
      const t = f.threads[0];
      if (!t) return done("(open)", { lead: o.noMessageLead, prose: o.noMessageProse, grounding: "unknown" });
      focus(threadId, t.subject, `${kind} · ${t.subject}`);
      return briefed(`(open ${t.subject})`, () => { const a = evidenceTimeline(f, threadId); a.suggest = "open_thread"; return renderAnswer(s, exId, { intent: "more", force: false }, f, a, t.subject); });
    }
  }
}

