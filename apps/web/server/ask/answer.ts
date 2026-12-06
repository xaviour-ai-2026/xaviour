/**
 * ASK XAVIOUR — answerers.
 *
 * Deterministic answerers (zero model calls) cover what Xaviour's state already
 * says: waiting / owed / unanswered / last contact / missed / find, and state
 * questions when a Today card or Waiting item carries the answer. They quote
 * what is KNOWN and say plainly what is not.
 *
 * `synthesize` is the ONE model path: a bounded, pseudonymized payload →
 * Sonnet 5 via the provider's generic `complete` → zod-validated JSON with a
 * grounding label → re-identified. Own RunBudget (1 call + 1 transient retry,
 * ≤500 output tokens, ≤$0.10). No tools, no loops, nothing sent.
 */
import { z } from "zod";
import type { AskObject, WaitingItem } from "@xaviour/core/schemas";
import { BudgetExceeded, DEFAULT_LIMITS, RunBudget, estimateTokens, type RunLimits } from "../ai/budget";
import { TransientProviderError, type AdjudicationProvider, type ProviderResult } from "../ai/adjudicator";
import { stripQuoted } from "../ai/draftContext";
import { recordAI } from "../pipeline/ledger";
import type { Pseudonymizer } from "../pseudo/pseudonymizer";
import type { AskFacts } from "./context";
import { buildModelPayload } from "./context";
import { languageDirective } from "../i18n/directive";
import { currentLanguage } from "../i18n/context";
import type { Language } from "../../lib/i18n/locale";
import { currentDateLocale, tr } from "../i18n/context";

export interface Answer {
  /** Answer-first sentence; `prose` carries the short narrative. */
  lead?: string;
  prose: string;
  grounding: "known" | "inferred" | "mixed" | "unknown";
  evidence: { label: string; detail: string }[];
  /** Suggested next step, rendered as a confirmable action by the orchestrator. */
  suggest?: "draft_reply" | "draft_followup" | "keep_waiting" | "open_thread" | "tell_more" | "search_more";
  /** Thread the answer is about (the orchestrator keeps it as the conversation's focus). */
  threadId?: string;
  /** Communication objects to render as cards (allowlisted kinds). */
  objects?: AskObject[];
  /** Proactive "Clear" when a card is resolved by later evidence. */
  clearable?: boolean;
  /** Search answers: more results exist than the cards shown → offer "See all". */
  seeAll?: boolean;
  /** Several plausible matches: the cards are candidates to choose from; the frame must not commit yet. */
  choose?: boolean;
}

/** Assistant voice: drop product boilerplate a card narrative may carry and internal wording. */
export function narrativeOf(text: string): string {
  return text
    .split(/(?<=[.!?])\s+/)
    .filter((sent) => !/xaviour (never|only tracks|is watching|isn't watching|nunca|solo hace el seguimiento|solo lleva|est[aá] vigilando|no est[aá] vigilando)|this only tracks|solo lleva la cuenta/i.test(sent))
    .join(" ")
    .replace(/\breconciled\b/gi, "updated")
    .trim();
}
/** This request's answer copy (English outside a request). */
export const A = () => tr().answers;
/** English keeps its established en-IE day-month format in every region; Spanish follows the request locale. */
export const dateFmt = () => (currentLanguage() === "en" ? "en-IE" : currentDateLocale());
export const shortDate = (iso: string) => new Date(iso).toLocaleDateString(dateFmt(), { day: "numeric", month: "short" });
/** A search "why" reason as shown to the user (the raw English reason still drives ranking). */
export const whyText = (w: string) => A().common.why(w);
const waitingObject = (w: WaitingItem, who: string, now: number): AskObject => {
  const c = A().common;
  return { kind: "waiting", id: w.waitingId, title: w.subject, subtitle: `${who} · ${w.direction === "owed_to_you" ? c.theyOweYou : c.youOweThem}`, meta: [c.since(shortDate(w.waitingSince)), w.state === "watching" ? A().time.waitingFor(daysSince(w.waitingSince, now)) : c.state(w.state), ...(w.softReview ? [A().waiting.noTimeframeChip] : [])], threadId: w.sourceRef.providerConversationId };
};

const dayMs = 864e5;
export const ago = (iso: string, now = Date.now()): string => {
  // Calendar-day difference (local), so 17 Aug is "2 days ago" on 19 Aug even if it arrived late in the evening.
  const day = (t: number) => { const x = new Date(t); return Math.floor(Date.UTC(x.getFullYear(), x.getMonth(), x.getDate()) / dayMs); };
  const d = day(now) - day(Date.parse(iso));
  const t = A().time;
  return d <= 0 ? t.today : d === 1 ? t.yesterday : d < 14 ? t.daysAgo(d) : d < 60 ? t.weeksAgo(Math.round(d / 7)) : t.monthsAgo(Math.round(d / 30));
};
const daysSince = (iso: string, now: number) => Math.floor((now - Date.parse(iso)) / dayMs);
const since = (iso: string, now = Date.now()): string => A().time.since(daysSince(iso, now));
const first = (name: string) => name.split(/\s+/)[0] ?? name;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/* ───────────────────── deterministic answerers ───────────────────── */

function waitingLine(w: WaitingItem, f: AskFacts, now: number): string {
  const t = A().waiting;
  const who = f.waitingLabels.get(w.waitingId) ?? w.counterpart.name;
  const when = w.softReview ? (w.softReview.due ? t.noTimeframeQuiet(w.softReview.days) : t.noTimeframe) : w.nextStep?.description ? t.next(w.nextStep.description.toLowerCase()) : "";
  // Narratives name the counterpart by its raw local-part ("support hasn't come back") — swap in the readable label.
  const narrative = w.narrative.replace(new RegExp(`\\b${w.counterpart.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`), who);
  return `${who} — “${clip(w.subject, 70)}”: ${narrative} ${when ? `${when}. ` : ""}${t.waitingFor(since(w.waitingSince, now))}`.replace(/\s+/g, " ").trim();
}

/** "What am I waiting on (from X)?" — Waiting items they owe me. */
export function answerWaiting(f: AskFacts, now = Date.now()): Answer {
  const t = A().waiting;
  const owed = f.waiting.filter((w) => w.direction === "owed_to_you" && w.state !== "resolved");
  const from = f.target?.label;
  if (owed.length === 0) {
    const last = f.threads.flatMap((th) => th.messages.filter((m) => !m.mine).map((m) => ({ ...m, subject: th.subject }))).sort((a, b) => b.at.localeCompare(a.at))[0];
    const tail = last ? t.theirLast(ago(last.at, now), clip(last.subject, 70)) : "";
    return { lead: t.nothingOpen(from), prose: f.target ? `${t.noneFromThem}${tail}` : t.noneOwed, objects: last ? [{ kind: "message", id: last.id, title: last.subject, subtitle: `${last.from} · ${shortDate(last.at)}`, threadId: f.threads[0]?.threadId }] : [], grounding: "known", evidence: [], suggest: last ? "open_thread" : undefined, threadId: f.threads[0]?.threadId };
  }
  if (owed.length === 1) { const w = owed[0]!; const who = f.waitingLabels.get(w.waitingId) ?? w.counterpart.name; return { lead: t.owesNext(who, !!w.softReview?.due), prose: waitingLine(w, f, now), objects: [waitingObject(w, who, now)], grounding: "known", evidence: [{ label: w.subject, detail: `${t.sinceDetail(w.waitingSince.slice(0, 10), A().common.state(w.state))}${w.softReview ? t.softReview(w.softReview.days) : ""}` }], suggest: w.softReview?.due ? "draft_followup" : "keep_waiting", threadId: w.sourceRef.providerConversationId }; }
  return { lead: t.many(owed.length, from), prose: owed.map((w) => `• ${waitingLine(w, f, now)}`).join("\n"), objects: owed.slice(0, 6).map((w) => waitingObject(w, f.waitingLabels.get(w.waitingId) ?? w.counterpart.name, now)), grounding: "known", evidence: owed.map((w) => ({ label: w.subject, detail: `${f.waitingLabels.get(w.waitingId) ?? w.counterpart.name} · ${A().common.since(w.waitingSince.slice(0, 10))} · ${A().common.state(w.state)}` })), threadId: owed[0]!.sourceRef.providerConversationId };
}

/** "Did I promise anything to X?" — Waiting items I owe + my own sent sentences that read as commitments. */
export function answerOwedByMe(f: AskFacts, now = Date.now()): Answer {
  const t = A().owed;
  const owed = f.waiting.filter((w) => w.direction === "you_owe" && w.state !== "resolved");
  const COMMIT = /[^.!?\n]*\b(i(’|')?ll|i will|i(’|')?m going to|will (send|do|get|have|check|confirm|let you know|come back|revert|book|call|forward)|by (monday|tuesday|wednesday|thursday|friday|tomorrow|end of|next week|eod)|leave it with me)\b[^.!?\n]*[.!?]?/i;
  // Soft-wrapped mail breaks sentences mid-line — unwrap single newlines before quoting a sentence; quoted history is dropped.
  const unwrap = (b: string) => stripQuoted(b).replace(/\r?\n(?!\r?\n)/g, " ");
  const quotes = f.mySent.map((m) => ({ m, q: unwrap(m.bodyText).match(COMMIT)?.[0]?.trim() })).filter((x): x is { m: typeof x.m; q: string } => !!x.q).slice(0, 3);
  if (owed.length === 0 && quotes.length === 0) {
    const seen = f.mySent.length ? t.checked(f.mySent.length) : f.target ? t.notHeld : "";
    return { lead: t.nothing(f.target?.label), prose: seen.trim(), grounding: f.mySent.length ? "known" : "unknown", evidence: [], threadId: f.threads[0]?.threadId };
  }
  const lines = [
    ...owed.map((w) => `• ${t.youOweLine(f.waitingLabels.get(w.waitingId) ?? w.counterpart.name, w.narrative, since(w.waitingSince, now))}`),
    ...quotes.map(({ m, q }) => `• ${t.youWrote(ago(m.receivedAt, now), clip(q, 160))}`),
  ];
  return { lead: owed.length ? t.yes(f.target?.label) : t.possibly, prose: lines.length === 1 ? lines[0]!.slice(2) : lines.join("\n"), objects: [...owed.map((w) => waitingObject(w, f.waitingLabels.get(w.waitingId) ?? w.counterpart.name, now)), ...quotes.map(({ m, q }) => ({ kind: "message" as const, id: m.id, title: m.subject, subtitle: `${A().common.you} · ${shortDate(m.receivedAt)}`, meta: [clip(q, 60)], threadId: m.threadId }))].slice(0, 6), grounding: owed.length ? "known" : "inferred", evidence: quotes.map(({ m, q }) => ({ label: t.yourMessage(m.receivedAt.slice(0, 10)), detail: q })), threadId: owed[0]?.sourceRef.providerConversationId ?? quotes[0]?.m.threadId };
}

/** "Who haven't I replied to?" — Today cards whose reply disposition is reply_needed (uncertain listed apart). */
export function answerUnanswered(f: AskFacts, now = Date.now()): Answer {
  const t = A().unanswered; const c = A().common;
  const open = f.decisions.filter((d) => d.state !== "decided" && d.decisionId.startsWith("d-"));
  const need = open.filter((d) => d.replyDisposition?.disposition === "reply_needed");
  const maybe = open.filter((d) => d.replyDisposition?.disposition === "uncertain");
  if (need.length === 0 && maybe.length === 0) return { lead: t.nobodyLead, prose: t.nobodyProse, grounding: "known", evidence: [] };
  const line = (d: typeof need[number]) => `• ${d.person.name}${d.company ? ` (${d.company})` : ""} — ${d.headline}, ${ago(d.sourceRef.receivedAt, now)}`;
  const lead = need.length ? t.lead(need.length, maybe.length) : t.nobodyClearly(maybe.length);
  const prose = [
    need.length ? need.map(line).join("\n") : "",
    maybe.length ? `${need.length ? "\n" : ""}${t.possiblyHeader}${maybe.map(line).join("\n")}` : "",
  ].join("");
  return { lead, prose, objects: [...need, ...maybe].slice(0, 6).map((d) => ({ kind: "decision" as const, id: d.decisionId, title: d.headline, subtitle: `${d.person.name}${d.company ? ` · ${d.company}` : ""}`, meta: [d.replyDisposition?.disposition === "reply_needed" ? c.needsReply : c.possibly, ago(d.sourceRef.receivedAt, now)], threadId: d.sourceRef.providerConversationId })), grounding: "known", evidence: [...need, ...maybe].map((d) => ({ label: d.person.name, detail: d.replyDisposition?.why.join(" ") ?? "" })), suggest: need.length ? "draft_reply" : undefined, threadId: need[0]?.sourceRef.providerConversationId };
}

/** "When did X last message me?" */
export function answerLastContact(f: AskFacts, now = Date.now()): Answer {
  const t = A().lastContact;
  if (!f.target) return { prose: t.who, grounding: "unknown", evidence: [] };
  const inbound = f.threads.flatMap((th) => th.messages.filter((m) => !m.mine).map((m) => ({ ...m, subject: th.subject, threadId: th.threadId }))).sort((a, b) => b.at.localeCompare(a.at))[0];
  const mine = f.threads.flatMap((th) => th.messages.filter((m) => m.mine).map((m) => ({ ...m, subject: th.subject }))).sort((a, b) => b.at.localeCompare(a.at))[0];
  if (!inbound) return { prose: t.none(f.target.label), grounding: "known", evidence: [] };
  const you = mine ? t.youLast(ago(mine.at, now), mine.at > inbound.at) : t.youNever;
  return { lead: t.lead(f.target.label, ago(inbound.at, now)), prose: `${shortDate(inbound.at)} — “${inbound.subject}”.${you}`, objects: [{ kind: "message", id: inbound.id, title: inbound.subject, subtitle: `${inbound.from} · ${shortDate(inbound.at)}`, threadId: inbound.threadId }], grounding: "known", evidence: [{ label: inbound.subject, detail: `${inbound.from} · ${inbound.at.slice(0, 16).replace("T", " ")}` }], suggest: "open_thread", threadId: inbound.threadId };
}

/** "Anything important I missed?" — Today + Waiting due + Review, deterministic. */
export function answerMissed(f: AskFacts, review: number, now = Date.now()): Answer {
  const t = A().missed;
  const open = f.decisions.filter((d) => d.state !== "decided");
  const need = open.filter((d) => d.replyDisposition?.disposition === "reply_needed");
  const notices = open.filter((d) => d.decisionId.startsWith("act-"));
  const due = f.waiting.filter((w) => w.direction === "owed_to_you" && w.state !== "resolved" && (w.softReview?.due || (w.nextStep && Date.parse(w.nextStep.at) <= now)));
  const parts: string[] = [];
  if (need.length) parts.push(t.reply(need.length, `${need.slice(0, 3).map((d) => first(d.person.name)).join(", ")}${need.length > 3 ? "…" : ""}`));
  if (notices.length) parts.push(t.notices(notices.length, `${notices.slice(0, 3).map((d) => d.company ?? d.person.name).join(", ")}${notices.length > 3 ? "…" : ""}`));
  if (due.length) parts.push(t.quiet(due.length, due.slice(0, 3).map((w) => f.waitingLabels.get(w.waitingId) ?? w.counterpart.name).join(", ")));
  if (review > 0) parts.push(t.review(review));
  if (parts.length === 0) return { lead: t.nothingLead, prose: t.nothingProse, grounding: "known", evidence: [] };
  const total = need.length + notices.length + due.length + review;
  return { lead: t.lead(total), prose: t.prose(parts.join("; ")), objects: [...need, ...notices].slice(0, 6).map((d) => ({ kind: "decision" as const, id: d.decisionId, title: d.headline, subtitle: d.company ?? d.person.name, meta: [ago(d.sourceRef.receivedAt, now)], threadId: d.sourceRef.providerConversationId })), grounding: "known", evidence: [...need, ...notices].slice(0, 6).map((d) => ({ label: d.person.name, detail: d.headline })), suggest: need.length ? "draft_reply" : undefined, threadId: need[0]?.sourceRef.providerConversationId };
}

/** "Find the thread about X" — list matches, newest first. */
export function answerFind(f: AskFacts, now = Date.now()): Answer {
  const t = A().find;
  if (!f.target) return { prose: t.ask, grounding: "unknown", evidence: [] };
  if (f.threads.length === 0) return { prose: t.none(f.target.label), grounding: "known", evidence: [] };
  const lines = f.threads.slice(0, 5).map((th) => `• “${th.subject}” — ${th.messages[0]!.from}, ${ago(th.lastAt, now)}`);
  return { lead: t.lead(f.threads.length, f.target.label), prose: lines.join("\n"), objects: f.threads.slice(0, 6).map((th) => ({ kind: "thread" as const, id: th.threadId, title: th.subject, subtitle: `${th.messages[0]!.from} · ${shortDate(th.lastAt)}`, meta: [A().common.msgCount(th.messages.length)], threadId: th.threadId })), grounding: "known", evidence: [], suggest: "open_thread", threadId: f.threads[0]!.threadId };
}

/**
 * "What happened with X?" — answered WITHOUT the model when Xaviour's own state
 * carries the answer (a Today card with reconciliation / disposition, or a
 * Waiting item). Returns null when synthesis is needed.
 */
export function answerStateFromCards(f: AskFacts, now = Date.now()): Answer | null {
  const t = A().state;
  const card = f.decisions.filter((d) => d.state !== "decided").sort((a, b) => b.sourceRef.receivedAt.localeCompare(a.sourceRef.receivedAt))[0];
  const w = f.waiting.filter((x) => x.state !== "resolved").sort((a, b) => b.waitingSince.localeCompare(a.waitingSince))[0];
  if (card?.reconciled) {
    const sure = card.reconciled.strength === "confirmed";
    return { lead: sure ? t.resolved : t.looksResolved(narrativeOf(card.reconciled.why).replace(/\.$/, "").replace(/^Later /, "a later ")), prose: `${narrativeOf(card.narrative)} ${sure ? t.settled(card.reconciled.why) : t.treatClosed}`, objects: [{ kind: "decision", id: card.decisionId, title: card.headline, subtitle: card.company ?? card.person.name, meta: [sure ? t.resolvedChip : t.likelyChip, ago(card.sourceRef.receivedAt, now)], threadId: card.sourceRef.providerConversationId }], clearable: card.state !== "decided", grounding: sure ? "known" : "inferred", evidence: (card.related ?? []).map((r) => ({ label: r.label, detail: `${r.subject} · ${r.receivedAt.slice(0, 10)}` })), suggest: "tell_more", threadId: card.sourceRef.providerConversationId };
  }
  if (w && (!card || w.waitingSince >= card.sourceRef.receivedAt)) {
    const a = answerWaiting({ ...f, waiting: [w] }, now);
    return { ...a, suggest: "tell_more" };
  }
  if (card?.replyDisposition && card.replyDisposition.why.length) {
    const d = card.replyDisposition;
    return { lead: t.asOf(ago(card.sourceRef.receivedAt, now), t.verdict[d.disposition]), prose: `${narrativeOf(card.narrative)} ${narrativeOf(d.why[0] ?? "")}`, objects: [{ kind: "decision", id: card.decisionId, title: card.headline, subtitle: card.company ?? card.person.name, meta: [ago(card.sourceRef.receivedAt, now)], threadId: card.sourceRef.providerConversationId }], grounding: "known", evidence: d.why.slice(1).map((x) => ({ label: t.why, detail: x })), suggest: d.disposition === "reply_needed" || d.disposition === "uncertain" ? "draft_reply" : "tell_more", threadId: card.sourceRef.providerConversationId };
  }
  return null;
}

/**
 * "Do you remember my reservation from last week?" — object-first recall over the
 * index: reservation/booking-shaped subjects (or the question's own nouns) in the
 * asked time window, newest first. Bodies, if held, give a one-line detail. No model.
 */
const RECALL_SHAPES: [string, RegExp][] = [
  ["reservation", /\b(reservation|booking|booked|table|dinner|lunch|hotel|stay|check-?in|confirmation)\b/i],
  ["event", /\b(flight|boarding|itinerary|ticket|tickets|train|concert|show|appointment|meeting invite)\b/i],
  ["message", /\b(order|delivery|parcel|invoice|receipt|refund|quote|offer|contract|lease)\b/i],
];
/** Window label (English, internal) → the localized "from last week" phrase key. */
const WINDOW_KEY = { "last week": "lastWeek", "this week": "thisWeek", yesterday: "yesterday", "last month": "lastMonth", "a few weeks ago": "fewWeeks" } as const;
export function timeWindow(text: string, now = Date.now()): { from: number; to: number; label: keyof typeof WINDOW_KEY } | null {
  const t = text.toLowerCase(); const d = 864e5;
  if (/\blast week\b/.test(t)) return { from: now - 14 * d, to: now - 5 * d, label: "last week" };
  if (/\b(this week|past few days|recently|the other day)\b/.test(t)) return { from: now - 7 * d, to: now, label: "this week" };
  if (/\byesterday\b/.test(t)) return { from: now - 2 * d, to: now - 0.5 * d, label: "yesterday" };
  if (/\blast month\b/.test(t)) return { from: now - 62 * d, to: now - 21 * d, label: "last month" };
  if (/\b(a few|couple of) weeks ago\b/.test(t)) return { from: now - 35 * d, to: now - 10 * d, label: "a few weeks ago" };
  return null;
}
export function answerRecall(question: string, index: { id: string; threadId: string; subject: string; fromName: string; fromEmail: string; receivedAt: string; sentByMe: boolean }[], held: { id: string; bodyText: string }[], now = Date.now()): Answer {
  const t = A().recall; const c = A().common;
  const kindHit = RECALL_SHAPES.find(([, re]) => re.test(question));
  const kind = (kindHit?.[0] ?? "message") as "reservation" | "event" | "message";
  const shapeRe = kindHit?.[1] ?? /.^/;
  const win = timeWindow(question, now);
  const fromWin = win ? t.fromWindow[WINDOW_KEY[win.label]] : undefined;
  const extraWords = question.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 4 && !/^(remember|reservation|booking|about|that|this|from|last|week|month|have|what|when|where|which|with|your|mine|there|were|yesterday|recently|email|mail|message|thread|does|did)$/.test(w));
  const cands = index
    .filter((m) => !m.sentByMe)
    .filter((m) => (win ? Date.parse(m.receivedAt) >= win.from && Date.parse(m.receivedAt) <= win.to : Date.parse(m.receivedAt) >= now - 45 * 864e5))
    .map((m) => { const s = `${m.subject} ${m.fromName}`.toLowerCase(); const score = (shapeRe.test(s) ? 10 : 0) + extraWords.filter((w) => s.includes(w)).length * 4; return { m, score }; })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.m.receivedAt.localeCompare(a.m.receivedAt))
    .slice(0, 3);
  if (cands.length === 0) return { lead: t.notSeen(t.kind[kind], fromWin), prose: t.notSeenProse, grounding: "unknown", evidence: [] };
  const top = cands[0]!.m;
  const body = held.find((h) => h.id === top.id)?.bodyText;
  const detail = body ? stripQuoted(body).replace(/\s+/g, " ").slice(0, 180) : undefined;
  const others = cands.slice(1).map((x) => x.m);
  return {
    lead: t.found(clip(top.subject, 80), fromWin),
    prose: `${t.fromOn(top.fromName || top.fromEmail, shortDate(top.receivedAt))} ${detail ? `${detail}… ` : ""}${others.length ? t.alsoSee(others.map((o) => `“${clip(o.subject, 50)}”`)) : t.unchanged}`,
    objects: [{ kind, id: top.id, title: top.subject, subtitle: `${top.fromName || top.fromEmail} · ${shortDate(top.receivedAt)}`, threadId: top.threadId }, ...others.map((o) => ({ kind: "message" as const, id: o.id, title: o.subject, subtitle: `${o.fromName || o.fromEmail} · ${shortDate(o.receivedAt)}`, threadId: o.threadId, prompt: c.showMe(clip(o.subject, 60)) }))],
    grounding: "known", evidence: cands.map((x) => ({ label: x.m.subject, detail: `${x.m.fromName || x.m.fromEmail} · ${x.m.receivedAt.slice(0, 10)}` })), suggest: "open_thread", threadId: top.threadId,
  };
}

/** "Was parking mentioned?" — a detail question about the active thread, answered by reading the held bodies. No model. */
export function answerDetail(question: string, f: AskFacts, threadId: string | undefined, now = Date.now()): Answer {
  const tx = A().detail;
  const t = f.threads.find((x) => x.threadId === threadId) ?? f.threads[0];
  if (!t) return { lead: tx.nothingLead, prose: tx.nothingProse, grounding: "unknown", evidence: [] };
  const STOPW = /^(was|were|is|are|did|does|do|there|any|anything|mention|mentioned|mentions|say|said|about|they|them|it|that|this|the|a|an|in|on|of|to|and|or|what|when|where|who|how|much|many|have|has|had|with|for|my|me|i|we|you|your|their)$/;
  const words = question.toLowerCase().replace(/[^a-z0-9\s'-]/g, " ").split(/\s+/).filter((w) => w.length >= 3 && !STOPW.test(w));
  const hits: { from: string; at: string; sentence: string }[] = [];
  for (const m of [...t.messages].sort((a, b) => a.at.localeCompare(b.at))) {
    if (!m.body) continue;
    for (const sentence of m.body.replace(/\s+/g, " ").split(/(?<=[.!?])\s+|\n/)) {
      if (words.some((w) => sentence.toLowerCase().includes(w))) { hits.push({ from: m.from, at: m.at, sentence: clip(sentence.trim(), 220) }); if (hits.length >= 4) break; }
    }
    if (hits.length >= 4) break;
  }
  const held = t.messages.filter((m) => m.body).length;
  if (words.length === 0) return { lead: tx.whatLead, prose: tx.whatProse(clip(t.subject, 60)), grounding: "unknown", evidence: [] };
  if (hits.length === 0) return { lead: tx.noLead(words.join("/")), prose: tx.noProse(held, clip(t.subject, 60), held < t.messages.length ? t.messages.length - held : 0), grounding: held ? "known" : "unknown", evidence: [], threadId: t.threadId };
  return { lead: tx.yesLead(words[0]!), prose: hits.map((h) => `${h.from} (${shortDate(h.at)}): “${h.sentence}”`).join("\n"), grounding: "known", evidence: hits.map((h) => ({ label: `${h.from} · ${h.at.slice(0, 10)}`, detail: h.sentence })), threadId: t.threadId, objects: [{ kind: "thread", id: t.threadId, title: t.subject, subtitle: A().common.messages(t.messages.length), threadId: t.threadId }] };
}

/** "What do I need to review?" — Today (pending decisions) + Review (uncertain) + Waiting due. Xaviour state only, no search. */
export function answerReview(f: AskFacts, review: number, now = Date.now()): Answer {
  const t = A().review;
  const open = f.decisions.filter((d) => d.state !== "decided");
  const due = f.waiting.filter((w) => w.direction === "owed_to_you" && w.state !== "resolved" && (w.softReview?.due || (w.nextStep && Date.parse(w.nextStep.at) <= now)));
  const bits = [
    ...open.slice(0, 6).map((d) => `• ${d.company ?? d.person.name} — ${d.headline}${d.replyDisposition?.disposition === "reply_needed" ? t.needsReply : ""}`),
    ...(due.length ? [t.quiet(due.length)] : []),
  ];
  return { lead: t.lead(open.length, review), prose: bits.join("\n"), objects: open.slice(0, 6).map((d) => ({ kind: "decision" as const, id: d.decisionId, title: d.headline, subtitle: d.company ?? d.person.name, meta: [d.replyDisposition?.disposition === "reply_needed" ? A().common.needsReply : d.decisionId.startsWith("act-") ? t.notice : t.message, ago(d.sourceRef.receivedAt, now)], threadId: d.sourceRef.providerConversationId })), grounding: "known", evidence: [], threadId: open[0]?.sourceRef.providerConversationId };
}

/** "noreply" / bare mailbox → the organisation's domain instead ("myaccount.energyservice.example"). */
const senderLabel = (m: { fromName: string; fromEmail: string }) => (m.fromName && !/^(no[-_]?reply|noreply|info|support|hello|admin|mail|notifications?)$/i.test(m.fromName.trim()) ? m.fromName : m.fromEmail.split("@")[1] ?? m.fromEmail);

/** Archive search result → answer. Assistant voice: what I found, the latest relevant one, the best 3–5, "See all" when there are more. Weak = honest miss. */
export function answerTopic(question: string, r: { terms: string[]; variantsTried: string[]; hits: { m: { id: string; threadId: string; subject: string; fromName: string; fromEmail: string; receivedAt: string }; score: number; why: string[]; matched?: string[] }[]; confident: boolean; scanned: number; fields: string[] }, mode: "topic" | "last_contact" | "count" | "refine" | "all" = "topic", now = Date.now(), label?: string): Answer {
  const t = A().topic; const c = A().common;
  const what = label ?? (r.terms.join(" ") || question);
  const subj = (h: { m: { subject: string } }) => h.m.subject || c.noSubject;
  const whys = (w: string[]) => w.map(whyText).join(", ");
  // Partial coverage: the best hit matches some terms (e.g. the sender) but not all (e.g. "complaint") — with coverage ranked first that
  // means nothing matches them all → one informed clarification, never a substitute. Applies even when the sender match is confident.
  if (r.hits.length && r.terms.length > 1 && mode === "topic" && (r.hits[0]!.matched ?? []).length < r.terms.length) {
    const best = r.hits[0]!; const got = best.matched ?? []; const missing = r.terms.filter((x) => !got.includes(x));
    if (got.length && missing.length) {
      // Candidates from BOTH sides: the ones matching what was found (e.g. Northgate) and any matching the missing part elsewhere (e.g. a "Formal Complaint" thread).
      const sideA = r.hits.filter((h) => (h.matched ?? []).some((x) => got.includes(x))).slice(0, 3);
      const sideB = r.hits.filter((h) => (h.matched ?? []).some((x) => missing.includes(x)) && !sideA.includes(h)).slice(0, 2);
      const near = [...sideA, ...sideB];
      return { lead: t.partialLead(got.join(" "), missing.join(" ")), prose: `${sideA.length ? t.partialFrom(got.join(" "), sideA.map((h) => `“${clip(subj(h), 55)}” · ${shortDate(h.m.receivedAt)}`).join("; ")) : ""}${sideB.length ? t.partialElsewhere(missing.join(" "), sideB.map((h) => `${c.subjFrom(clip(subj(h), 55), senderLabel(h.m))} · ${shortDate(h.m.receivedAt)}`).join("; ")) : ""}${t.partialAsk}`, objects: near.map((h) => ({ kind: "message" as const, id: h.m.id, title: subj(h), subtitle: `${senderLabel(h.m)} · ${shortDate(h.m.receivedAt)}`, meta: [t.matches((h.matched ?? []).join(" "))], threadId: h.m.threadId, prompt: c.showMe(clip(h.m.subject || h.m.fromName, 60)) })), grounding: "inferred", evidence: near.map((h) => ({ label: h.m.subject, detail: `${senderLabel(h.m)} · ${h.m.receivedAt.slice(0, 10)} · ${whys(h.why)}` })), suggest: "search_more", choose: true };
    }
  }
  // Variant-only matches (Stage B found "energy" for "power people"): related mail exists, but it is NOT what was asked → possible, never certain, and the frame is left alone.
  const related = !r.confident ? r.hits.filter((h) => h.score >= 4 && h.why.some((w) => /\(variant\)$/.test(w))).slice(0, 4) : [];
  if (!r.confident && related.length) {
    const via = [...new Set(related.flatMap((h) => h.why.filter((w) => /\(variant\)$/.test(w)).map((w) => w.replace(/^[a-z ]+“|”.*$/g, ""))))].slice(0, 3);
    return { lead: t.relatedLead(what), prose: t.relatedProse(what, via.map((v) => `“${v}”`).join(", "), related.map((h) => `${c.subjFrom(clip(subj(h), 50), senderLabel(h.m))} · ${shortDate(h.m.receivedAt)}`).join("; ")), objects: related.map((h) => ({ kind: "message" as const, id: h.m.id, title: subj(h), subtitle: `${senderLabel(h.m)} · ${shortDate(h.m.receivedAt)}`, meta: [c.related], threadId: h.m.threadId })), grounding: "inferred", evidence: related.map((h) => ({ label: h.m.subject, detail: `${senderLabel(h.m)} · ${h.m.receivedAt.slice(0, 10)} · ${whys(h.why)}` })), suggest: "search_more" };
  }
  if (!r.confident || r.hits.length === 0) {
    const scanned = currentLanguage() === "en" ? r.scanned.toLocaleString() : r.scanned.toLocaleString(currentDateLocale());
    const also = r.variantsTried.length > r.terms.length ? r.variantsTried.filter((v) => !r.terms.includes(v)).slice(0, 5).map((v) => `“${v}”`).join(", ") : "";
    return { lead: t.weakLead(what), prose: t.weakProse(scanned, r.fields.includes("body"), also), grounding: "unknown", evidence: r.hits.slice(0, 3).map((h) => ({ label: h.m.subject, detail: `${h.m.fromName || h.m.fromEmail} · ${h.m.receivedAt.slice(0, 10)} · ${t.weak(whys(h.why))}` })), suggest: "search_more" };
  }
  // Best match leads; the newest hit that cleared the bar is mentioned when it differs.
  const best = r.hits[0]!;
  const latest = [...r.hits].filter((h) => h.score >= 4).sort((a, b) => b.m.receivedAt.localeCompare(a.m.receivedAt))[0] ?? best;
  const top = mode === "last_contact" ? latest : best;
  const who = senderLabel(top.m);
  // One card per distinct subject (newest first) — twenty "REN Verification Code" threads are one thing to the reader.
  const seenSubj = new Set<string>();
  const distinct = r.hits.filter((h) => { const k = h.m.subject.toLowerCase().replace(/^(re|fw|fwd):\s*/g, "").replace(/\d+/g, "#").trim(); if (seenSubj.has(k)) return false; seenSubj.add(k); return true; });
  const countOf = (h: typeof top) => r.hits.filter((x) => x.m.subject === h.m.subject).length;
  const shown = mode === "all" ? distinct.slice(0, 6) : distinct.slice(0, 5);
  const objects = shown.map((h) => ({ kind: "message" as const, id: h.m.id, title: subj(h), subtitle: `${senderLabel(h.m)} · ${shortDate(h.m.receivedAt)}`, meta: [h.why[0] ? whyText(h.why[0].replace(/ \(variant\)$/, "")) : c.match, ...(countOf(h) > 1 ? [`×${countOf(h)}`] : [])], threadId: h.m.threadId }));
  const evidence = r.hits.slice(0, mode === "all" ? 20 : 8).map((h) => ({ label: subj(h), detail: `${senderLabel(h.m)} · ${h.m.receivedAt.slice(0, 10)} · ${whys(h.why)}` }));
  const total = r.hits.length >= 20 ? "20+" : String(r.hits.length);
  const more = distinct.length > shown.length || r.hits.length > shown.length;
  const list = (hs: typeof distinct) => hs.map((h) => `“${clip(subj(h), 50)}” · ${shortDate(h.m.receivedAt)}`).join("; ");
  if (mode === "last_contact") return { lead: t.lastLead(ago(top.m.receivedAt, now), shortDate(top.m.receivedAt), who), prose: `“${top.m.subject}”.${r.hits.length > 1 ? t.lastTotal(total, what, distinct.length) : ""}`, objects: objects.slice(0, 3), grounding: "known", evidence, suggest: "open_thread", threadId: top.m.threadId, seeAll: more };
  if (mode === "refine") return { lead: t.refineLead(what, total, who, ago(top.m.receivedAt, now)), prose: `“${top.m.subject}”${distinct.length > 1 ? t.refineAlso(list(distinct.slice(1, 3))) : ""}.`, objects, grounding: "known", evidence, suggest: "open_thread", threadId: top.m.threadId, seeAll: more };
  if (mode === "all") return { lead: t.allLead(total, what), prose: t.allProse(distinct.length), objects, grounding: "known", evidence, threadId: top.m.threadId };
  // Several plausible, none clearly ahead (different subjects within ~75% of the top) → show 2–5 and ask which.
  const rivals = distinct.slice(1).filter((h) => h.score >= best.score * 0.75 && senderLabel(h.m) !== senderLabel(best.m) || (h.score >= best.score * 0.9 && h.m.subject.toLowerCase() !== best.m.subject.toLowerCase()));
  // Entity hits (sender/acronym/mailbox/domain) are "many results from one place" → answer directly. A bare topic word (subject/body only)
  // with several different senders close to the top is genuinely ambiguous → show 2–5 and ask which.
  const entityHit = best.why.some((w) => /^(sender|acronym|mailbox|domain)|in sender$/.test(w));
  const diverseSenders = new Set([best, ...rivals].map((h) => senderLabel(h.m))).size >= 3;
  if (mode === "topic" && rivals.length >= 1 && !entityHit && diverseSenders) {
    const cands = [best, ...rivals].slice(0, 5);
    return { lead: t.chooseLead, prose: cands.map((h, i) => `${i + 1}. ${c.subjFrom(clip(subj(h), 60), senderLabel(h.m))} · ${shortDate(h.m.receivedAt)}`).join("\n"), objects: cands.map((h) => ({ kind: "message" as const, id: h.m.id, title: subj(h), subtitle: `${senderLabel(h.m)} · ${shortDate(h.m.receivedAt)}`, meta: [h.why[0] ? whyText(h.why[0].replace(/ \((variant|topic)\)$/, "")) : c.match], threadId: h.m.threadId, prompt: c.showMe(clip(h.m.subject || h.m.fromName, 60)) })), grounding: "known", evidence, suggest: "open_thread", threadId: best.m.threadId, seeAll: more, choose: true };
  }
  const sameAsLatest = latest.m.id === best.m.id;
  return { lead: t.foundLead(what, sameAsLatest, who, ago(top.m.receivedAt, now), clip(top.m.subject, 80)), prose: `${sameAsLatest ? "" : t.latestRelated(clip(latest.m.subject, 60), senderLabel(latest.m), ago(latest.m.receivedAt, now))}${t.count(total, r.hits.length, distinct.length, top.why.slice(0, 2).map((w) => whyText(w.replace(/ \(variant\)$/, ""))).join(", "))}${distinct.length > 1 ? t.also(list(distinct.slice(1, 4))) : ""}`, objects, grounding: "known", evidence, suggest: "open_thread", threadId: top.m.threadId, seeAll: more };
}

/** "Was there a verification code?" over the last search: filter its hits by the question's terms (subject/sender/held body). */
export function refineWithin<H extends { m: { id: string; subject: string; fromName: string; fromEmail: string; receivedAt: string } }>(hits: H[], terms: string[], bodies: Map<string, string>): H[] {
  if (terms.length === 0) return [];
  const re = terms.map((t) => new RegExp(`(^|[^a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(s)?(?=$|[^a-z0-9])`, "i"));
  return hits.map((h) => { const hay = `${h.m.subject} ${h.m.fromName} ${h.m.fromEmail}`.toLowerCase(); const body = (bodies.get(h.m.id) ?? "").toLowerCase(); const n = re.filter((x) => x.test(hay) || x.test(body)).length; return { h, n }; }).filter((x) => x.n > 0).sort((a, b) => b.n - a.n || b.h.m.receivedAt.localeCompare(a.h.m.receivedAt)).map((x) => x.h);
}

/* ───────────────────── model synthesis ───────────────────── */

export const ASK_LIMITS: RunLimits = {
  ...DEFAULT_LIMITS,
  maxMessages: 1, maxCallsPerMessage: 1, maxRetriesPerMessage: 1, maxCallsPerRun: 2, concurrency: 1,
  callTimeoutMs: 30_000, runTimeoutMs: 45_000,
  maxInputChars: 16_000, maxOutputTokens: 500, maxInputTokensPerRun: 10_000, maxOutputTokensPerRun: 1_000, maxCostUsdPerRun: 0.1,
};

export const ASK_SYSTEM_PROMPT = `You are Xaviour, answering ONE question about the user's own email communication, using ONLY the context supplied. You have no tools, take no actions and never send anything.
Rules:
- Answer from the context. The "structured" block is what Xaviour already determined (current state, reconciliation, commitments) — respect it; it is newer than any single message unless a thread message plainly postdates it.
- Distinguish what the messages SAY (known) from what you conclude (inferred) from what the context does not contain (unknown). If evidence conflicts, say so. If nothing in the context answers the question, say that — never answer from general knowledge, never invent dates, amounts, names or outcomes.
- Lead with the useful answer in one or two sentences, then only the supporting context that matters. Concise, plain, narrative. Refer to people by the PERSON_n tokens exactly as given (they are replaced with real names afterwards); the user is "you", ME is the user.
- Cite the message refs you relied on (e.g. t1.m2). Suggest at most one next step from: draft_reply, draft_followup, keep_waiting, open_thread — or none.
Answer in EXACTLY this tagged-line format and nothing else (no JSON, no markdown):
ANSWER: <the answer, ≤120 words, may span lines>
GROUNDING: known | inferred | mixed | unknown
EVIDENCE: <ref> — <short note>; <ref> — <short note>   (≤4 items, or "none")
SUGGEST: draft_reply | draft_followup | keep_waiting | open_thread | none`;

/** The Ask prompt for one question: fixed rules + the allow-listed language line (never a raw locale). */
export function askSystemPrompt(language: Language): string {
  return `${ASK_SYSTEM_PROMPT}\n${languageDirective(language)} The tag names (ANSWER, GROUNDING, EVIDENCE, SUGGEST) and their values stay in English.`;
}

const ModelAnswerSchema = z.object({
  answer: z.string().min(1).max(1200),
  grounding: z.enum(["known", "inferred", "mixed", "unknown"]),
  evidence: z.array(z.object({ ref: z.string(), note: z.string().max(300) })).max(6).default([]),
  suggest: z.enum(["draft_reply", "draft_followup", "keep_waiting", "open_thread"]).nullable().default(null),
}).strict();

export interface SynthesisResult {
  answer?: Answer;
  outcome: "ok" | "retried_ok" | "budget" | "timeout" | "malformed" | "error" | "unavailable";
  calls: number; latencyMs: number; usage: { inputTokens: number; outputTokens: number }; costUsd: number; modelId: string;
  payloadChars: number; truncated: boolean; note?: string;
}

/** Tagged lines → object (robust to quotes/newlines inside the answer, unlike JSON) → zod. */
export function parseTagged(text: string) {
  const m = text.match(/ANSWER:\s*([\s\S]*?)\n\s*GROUNDING:\s*(\w+)\s*\n\s*EVIDENCE:\s*([\s\S]*?)\n\s*SUGGEST:\s*([\w-]+)/i) ?? text.match(/ANSWER:\s*([\s\S]*?)\n\s*GROUNDING:\s*(\w+)\s*(?:\n\s*EVIDENCE:\s*([\s\S]*?))?\s*$/i);
  if (!m) return { ok: false as const, error: "output not in ANSWER/GROUNDING/EVIDENCE/SUGGEST form" };
  const evidence = (m[3] ?? "").trim().toLowerCase() === "none" ? [] : (m[3] ?? "").split(/;|\n/).map((x) => x.trim()).filter(Boolean).map((x) => { const mm = x.match(/^([tT]\d+(?:\.m\d+)?)\s*[—–-]\s*(.*)$/); return mm ? { ref: mm[1]!, note: mm[2]!.slice(0, 300) } : null; }).filter((x): x is { ref: string; note: string } => !!x).slice(0, 6);
  const suggestRaw = (m[4] ?? "none").trim().toLowerCase();
  const r = ModelAnswerSchema.safeParse({ answer: m[1]!.trim(), grounding: m[2]!.trim().toLowerCase(), evidence, suggest: suggestRaw === "none" || suggestRaw === "null" ? null : suggestRaw });
  return r.success ? { ok: true as const, data: r.data } : { ok: false as const, error: r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
}

async function callWithTimeout(provider: AdjudicationProvider, system: string, user: string, budget: RunBudget): Promise<ProviderResult> {
  const ctl = new AbortController();
  const onRunAbort = () => ctl.abort(budget.signal.reason);
  budget.signal.addEventListener("abort", onRunAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(new Error("call timeout")), budget.limits.callTimeoutMs);
  try {
    return await Promise.race([
      provider.complete!(system, user, { signal: ctl.signal, maxOutputTokens: budget.limits.maxOutputTokens }),
      new Promise<never>((_, reject) => ctl.signal.addEventListener("abort", () => reject(ctl.signal.reason ?? new Error("aborted")), { once: true })),
    ]);
  } finally { clearTimeout(timer); budget.signal.removeEventListener("abort", onRunAbort); }
}

/** One bounded synthesis call (+1 transient retry). Tokens re-identified; ledger record written. */
export async function synthesize(question: string, facts: AskFacts, provider: AdjudicationProvider, pseudo: Pseudonymizer, opts: { route: string; limits?: Partial<RunLimits>; record?: typeof recordAI; now?: () => number; language?: Language } ): Promise<SynthesisResult> {
  const system = askSystemPrompt(opts.language ?? currentLanguage());
  const now = opts.now ?? Date.now;
  const limits: RunLimits = { ...ASK_LIMITS, ...opts.limits };
  const budget = new RunBudget(limits, provider.modelId, now);
  const { payload, refs, truncated } = buildModelPayload(question, facts, pseudo, new Date(now()));
  const user = JSON.stringify(payload).slice(0, limits.maxInputChars);
  const started = now();
  let calls = 0; const usage = { inputTokens: 0, outputTokens: 0 }; let retriesLeft = limits.maxRetriesPerMessage;
  const done = (outcome: SynthesisResult["outcome"], extra: Partial<SynthesisResult> = {}): SynthesisResult => {
    budget.close();
    const res: SynthesisResult = { outcome, calls, latencyMs: now() - started, usage, costUsd: budget.snapshot().costUsd, modelId: provider.modelId, payloadChars: user.length, truncated, ...extra };
    (opts.record ?? recordAI)(facts.threads[0]?.messages[0]?.id ?? "ask", `ask_${opts.route}`, { runId: `ask-${started.toString(36)}`, modelId: provider.modelId, at: new Date(now()).toISOString(), outcome: outcome === "unavailable" ? "error" : outcome, calls, latencyMs: res.latencyMs, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, estCostUsd: res.costUsd, deterministic: "uncertain", note: res.note ?? res.answer?.grounding });
    return res;
  };
  // Internal reason code only — the caller turns an unavailable outcome into user copy of its own.
  if (!provider.complete) return done("unavailable", { note: "no_completion_seam" });
  for (;;) {
    if (calls >= limits.maxCallsPerMessage + limits.maxRetriesPerMessage) return done("error", { note: "per-question call cap" });
    try { budget.reserve(estimateTokens(user.length + system.length)); } catch (e) { return done("budget", { note: e instanceof BudgetExceeded ? e.reason : String(e) }); }
    calls += 1;
    try {
      const res = await callWithTimeout(provider, system, user, budget);
      usage.inputTokens += res.usage.inputTokens; usage.outputTokens += res.usage.outputTokens; budget.settle(res.usage);
      const parsed = parseTagged(res.text);
      if (!parsed.ok) return done("malformed", { note: parsed.error });
      const ev = parsed.data.evidence.map((e) => { const r = refs.get(e.ref); const t = r ? facts.threads.find((x) => x.threadId === r.threadId) : undefined; const m = t?.messages.find((x) => x.id === r?.messageId); return { label: t ? `${t.subject}${m ? ` · ${m.from} · ${m.at.slice(0, 10)}` : ""}` : e.ref, detail: pseudo.reidentify(e.note) }; });
      const firstRef = parsed.data.evidence.map((e) => refs.get(e.ref)?.threadId).find(Boolean) ?? facts.threads[0]?.threadId;
      const full = pseudo.reidentify(parsed.data.answer).trim();
      // Answer-first: the first sentence becomes the lead, the rest the narrative.
      const cut = full.match(/^(.{20,220}?[.!?])(\s+[\s\S]+)$/);
      return done(calls > 1 ? "retried_ok" : "ok", { answer: { lead: cut ? cut[1] : undefined, prose: cut ? cut[2]!.trim() : full, grounding: parsed.data.grounding, evidence: ev, suggest: parsed.data.suggest ?? undefined, threadId: firstRef } });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof BudgetExceeded || budget.isTripped) return done("budget", { note: msg });
      if (msg === "call timeout") return done("timeout", { note: msg });
      if (e instanceof TransientProviderError && retriesLeft > 0) { retriesLeft -= 1; continue; }
      return done("error", { note: msg });
    }
  }
}
