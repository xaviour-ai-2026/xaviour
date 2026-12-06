/**
 * ASK XAVIOUR — help AFTER retrieval. Once a conversation is in focus (found by
 * search, tapped, or asked about), this builds the assistant's brief for it:
 *   • stance  — act | your_call | wait | nudge | nothing  (deterministic, from
 *               the EXISTING reply disposition / Waiting / reconciliation logic)
 *   • narrative — what happened · what changed · what is still open
 *   • actions — 1–3 existing capabilities that fit the stance (never invented)
 * and answers the natural follow-ups on that object: Why? · Anything newer? ·
 * What would you do? · Compare with the previous email. All deterministic; the
 * model is used for the narrative ONLY when the structured state carries no
 * story and the thread has real human text (one bounded `synthesize` call,
 * cached per thread version). Nothing here writes to Gmail.
 */
import type { Decision, WaitingItem } from "@xaviour/core/schemas";
import type { AdjudicationProvider } from "../ai/adjudicator";
import { stripQuoted } from "../ai/draftContext";
import type { GoogleAccountContext } from "../google/accountContext";
import type { AuthenticatedUser } from "../identity";
import { dispositionForMessage, heldMessages, loadThreadsFor } from "../pipeline/drafts";
import type { IndexedMessage } from "../pipeline/indexer";
import { freshText, type DispositionResult } from "../pipeline/replyDisposition";
import type { Pseudonymizer } from "../pseudo/pseudonymizer";
import { A, ago, narrativeOf, shortDate, synthesize, type Answer } from "./answer";
import type { AskFacts, ThreadView } from "./context";
import type { AskTarget } from "./resolve";
import { currentLanguage } from "../i18n/context";
import { recordLegacySpend } from "../vnext/spendGuard";

export type Stance = "act" | "your_call" | "wait" | "nudge" | "nothing";
/** Existing capabilities only — the orchestrator maps each to its allowlisted PendingAction. */
export type BriefActionKind = "draft_reply" | "draft_followup" | "keep_waiting" | "nudge" | "resolve_card" | "open_thread";

export interface BriefMessage { id: string; from: string; fromEmail: string; at: string; mine: boolean; automated: boolean; text?: string }
export interface Brief {
  threadId: string;
  subject: string;
  /** Counterpart label (person or organisation). */
  who: string;
  target?: AskTarget;
  messages: BriefMessage[]; // oldest first
  latest: BriefMessage;
  latestInbound?: BriefMessage;
  card?: Decision;
  waiting?: WaitingItem;
  dispo?: DispositionResult;
  stance: Stance;
  /** The verdict sentence (lead). */
  verdict: string;
  /** What happened / what changed / what's open — the narrative under the verdict. */
  happened: string;
  changed: string;
  why: string[];
  actions: BriefActionKind[];
  decisionId?: string;
  waitingId?: string;
  /** When the narrative came from the model. */
  modelled: boolean;
  usage?: { inputTokens: number; outputTokens: number; costUsd: number };
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const GREETING = /^(hi|hello|hey|dear|good (morning|afternoon|evening))\b[^,!.\n]{0,40}[,!.]?\s*/i;
const AUTO_NAME = /^(no[-_]?reply|noreply|donotreply|info|support|hello|admin|mail|notifications?|alerts?|team)$/i;

/** First meaningful sentence of a body — fresh text only, greeting dropped, whitespace collapsed. Exported for tests. */
export function gist(body: string | undefined, max = 160): string {
  if (!body) return "";
  const t = freshText(stripQuoted(body)).replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))).replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").replace(GREETING, "").trim();
  const first = t.split(/(?<=[.!?])\s+(?=[A-Z0-9“"'])/)[0] ?? t;
  return clip(first.trim(), max);
}

/** "noreply" / bare mailbox → the organisation's domain ("myaccount.energyservice.example" → "Myaccount"). */
function labelOf(name: string, email: string): string {
  if (name && !AUTO_NAME.test(name.trim())) return name.replace(/\s*<.*$/, "");
  const org = email.split("@")[1]?.split(".").find((p) => !["mail", "email", "e", "news", "info", "notify", "em", "m", "www"].includes(p)) ?? email;
  return org ? org.charAt(0).toUpperCase() + org.slice(1) : email;
}

/** The person/org to reply to when the focus is a thread rather than a person: the latest inbound sender. */
export function targetFromThread(index: IndexedMessage[], threadId: string): AskTarget | undefined {
  const inbound = index.filter((m) => m.threadId === threadId && !m.sentByMe).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))[0];
  if (!inbound) return undefined;
  const email = inbound.fromEmail.toLowerCase();
  return { label: labelOf(inbound.fromName, email), emails: [email], domain: email.split("@")[1], matchedBy: "session" };
}

/** Which follow-up on the active object this is (null = not an object follow-up). Exported for tests. */
export type Followup = "why" | "newer" | "advice" | "compare" | "brief";
const WHY_RE = /^(but |and |ok(ay)?,? |so )?(why( not| is that| so| do you (say|think) (that|so)| that)?|how come|what makes you (say|think) that|explain( that| why| it)?)\??$/i;
const NEWER_RE = /\b(anything (newer|more recent|else since|since)|anything new (on|with|about|since|here|in) (this|it|that|the|here)|any(thing)? newer|newer (one|email|message|ones)?|any updates? (since|on (this|it|that))|has anything (changed|happened|come in|arrived) since|(is|was) there (anything |something )?(newer|more recent|after (that|this))|since then|after (that|this) (one|email|message)?|latest on (this|it|that)|did they (reply|respond|come back|write back|answer)( since| after| yet)?|have they (replied|responded|come back|written back|answered)( since| yet)?)\b/i;
const ADVICE_RE = /\b(what would you do|what should i do|what do you (suggest|recommend|think i should do|think)|your (advice|recommendation|call|take|view)|should i (reply|respond|answer|wait|chase|follow up|nudge|do anything|worry|act)|do i (need|have) to (do|reply|respond|act|answer)( anything| something)?|is there anything (i (need|have) to do|to do)|what(’|')?s (my|the) next (step|move)|do i owe (them|him|her|a reply|anything))\b/i;
const COMPARE_RE = /\b(compare|comparison|difference|differ|what(’|')?s (changed|different|new) (vs|versus|compared|from|since|against) (the )?(previous|earlier|last|first)|(vs\.?|versus|against) the (previous|last|earlier|first)|how does (it|this|that) (differ|compare))\b/i;
const BRIEF_RE = /^(ok(ay)?,? |so,? |and,? )?(what (happened|is this|is it|was that|is that|is going on|was it)( about| here)?|what(’|')?s (this|it|that|the story|going on|the situation|the status)( about| here| with (it|this|that))?|summari[sz]e( it| this| that)?|recap( it| this)?|catch me up( on (it|this|that))?|where (do we|does it|does this|does that) stand|status( of (it|this|that))?|tell me about (it|this|that)|brief me( on (it|this|that))?|so\??|and\??)\??$/i;
export function classifyFollowup(text: string): Followup | null {
  const t = text.trim();
  const words = t.split(/\s+/).length;
  if (WHY_RE.test(t)) return "why";
  if (COMPARE_RE.test(t) && words <= 12) return "compare";
  if (NEWER_RE.test(t) && words <= 12) return "newer";
  if (ADVICE_RE.test(t) && words <= 14) return "advice";
  if (BRIEF_RE.test(t)) return "brief";
  return null;
}

/* ───────────────────────── building the brief ───────────────────────── */

export interface BriefInputs {
  ctx: GoogleAccountContext;
  threadId: string;
  index: IndexedMessage[];
  decisions: Decision[];
  waiting: WaitingItem[];
  myEmail: string;
  now?: number;
  /** Session user — scopes held-body caches; omitted only in direct unit tests. */
  user?: AuthenticatedUser;
  /** Model narrative allowed this turn (focus/open/ask turns — not plain search hits). */
  model?: { provider: AdjudicationProvider; pseudo: Pseudonymizer } | null;
}

/** Messages of the thread (≤8 newest, oldest first) with fresh text for the ones held; ONE bounded fetch for the newest 5 missing. */
async function threadMessages(ctx: GoogleAccountContext, threadId: string, index: IndexedMessage[], myEmail: string, user?: AuthenticatedUser): Promise<BriefMessage[]> {
  const ms = index.filter((m) => m.threadId === threadId).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, 8);
  const held = new Set(heldMessages(user).map((m) => m.id));
  const missing = ms.slice(0, 5).filter((m) => !held.has(m.id)).map((m) => m.id);
  if (missing.length) await loadThreadsFor(ctx, missing, myEmail, user);
  const bodies = new Map(heldMessages(user).map((m) => [m.id, m]));
  return ms.reverse().map((m) => { const h = bodies.get(m.id); return { id: m.id, from: m.sentByMe ? A().common.you : labelOf(m.fromName, m.fromEmail), fromEmail: m.fromEmail, at: m.receivedAt, mine: m.sentByMe, automated: m.isFromNoReply || m.hasListUnsubscribe || (!!h && (h.isFromNoReply || h.hasListUnsubscribe)), text: h ? h.bodyText : undefined }; });
}

/** Narrative cache: one model story per thread version (newest message id). */
const stories = new Map<string, { happened: string; changed: string; usage?: Brief["usage"] }>();
export function _resetBriefCache(): void { stories.clear(); }

export async function buildBrief(inp: BriefInputs): Promise<Brief | null> {
  const now = inp.now ?? Date.now();
  const messages = await threadMessages(inp.ctx, inp.threadId, inp.index, inp.myEmail, inp.user);
  if (messages.length === 0) return null;
  const latest = messages[messages.length - 1]!;
  const latestInbound = [...messages].reverse().find((m) => !m.mine);
  const subject = inp.index.find((m) => m.threadId === inp.threadId)?.subject ?? "";
  const t = A().brief;
  const who = latestInbound?.from ?? A().common.them;
  const card = inp.decisions.find((d) => d.sourceRef.providerConversationId === inp.threadId && d.state !== "decided") ?? inp.decisions.find((d) => d.sourceRef.providerConversationId === inp.threadId);
  const waiting = inp.waiting.find((w) => w.sourceRef.providerConversationId === inp.threadId && w.state !== "resolved") ?? inp.waiting.find((w) => w.sourceRef.providerConversationId === inp.threadId);
  const decisionId = card?.decisionId ?? (latestInbound ? `d-${latestInbound.id}` : undefined);
  // Reply gating: the card's disposition if it has one, else the same deterministic rule on the latest inbound (read-only).
  let dispo: DispositionResult | undefined = card?.replyDisposition ? { disposition: card.replyDisposition.disposition, why: card.replyDisposition.why, commitment: card.replyDisposition.commitment, score: { reply: 0, waiting: 0, closed: 0 } } : undefined;
  if (!dispo && latestInbound && decisionId) { try { dispo = (await dispositionForMessage(inp.ctx, decisionId, inp.user)) ?? undefined; } catch { dispo = undefined; } }

  // ── stance: deterministic, from existing state (reconciliation > Waiting > disposition > automated) ──
  const why: string[] = [];
  let stance: Stance;
  const owedToYou = waiting && waiting.direction === "owed_to_you" && waiting.state !== "resolved" ? waiting : undefined;
  const youOwe = waiting && waiting.direction === "you_owe" && waiting.state !== "resolved" ? waiting : undefined;
  const overdue = !!owedToYou && (owedToYou.softReview?.due || (!!owedToYou.nextStep && Date.parse(owedToYou.nextStep.at) <= now));
  if (card?.reconciled && card.state !== "decided") { stance = "nothing"; why.push(card.reconciled.strength === "confirmed" ? t.settled(narrativeOf(card.reconciled.why)) : t.looksResolved(narrativeOf(card.reconciled.why))); }
  else if (youOwe) { stance = "act"; why.push(t.youOweStep(who, narrativeOf(youOwe.narrative))); }
  else if (owedToYou && overdue) { stance = "nudge"; why.push(t.committed(who, shortDate(owedToYou.waitingSince), owedToYou.softReview?.days)); }
  else if (owedToYou) { stance = "wait"; why.push(t.owesStep(who, owedToYou.nextStep?.description ? owedToYou.nextStep.description.toLowerCase() : "", shortDate(owedToYou.waitingSince))); }
  else if (latest.mine) { stance = "wait"; why.push(t.ballWith(shortDate(latest.at), who)); }
  else if (dispo?.disposition === "reply_needed") { stance = "act"; why.push(...dispo.why.slice(0, 2)); }
  else if (dispo?.disposition === "waiting") { stance = "wait"; why.push(...dispo.why.slice(0, 2)); }
  else if (dispo?.disposition === "no_reply_needed") { stance = "nothing"; why.push(...dispo.why.slice(0, 2)); }
  else if (latestInbound?.automated) { stance = "nothing"; why.push(t.automated); }
  else if (dispo?.disposition === "uncertain") { stance = "your_call"; why.push(...(dispo.why.length ? dispo.why.slice(0, 2) : [t.noEvidence])); }
  else { stance = "your_call"; why.push(t.cantRead); }

  // ── verdict (lead) ──
  const verdict = stance === "act" ? (youOwe ? t.verdictYouOwe(who) : t.verdictReply)
    : stance === "your_call" ? t.verdictYourCall(who)
    : stance === "nudge" ? t.verdictNudge(who)
    : stance === "wait" ? t.verdictWait(latestInbound?.from) // sent-only thread: no inbound sender to name
    : card?.reconciled ? t.verdictResolved : latestInbound?.automated ? t.verdictAutomated : t.verdictNothing;

  // ── narrative: structured state first; otherwise the thread itself (model when allowed, deterministic fallback) ──
  let happened = card ? narrativeOf(card.narrative) : waiting ? narrativeOf(waiting.narrative) : "";
  const first = messages[0]!;
  const n = messages.length; const mine = messages.filter((m) => m.mine).length;
  const span = n === 1 ? t.spanOne(first.mine ? undefined : first.from, ago(first.at, now)) : t.spanMany(n, shortDate(first.at), mine);
  const latestGist = gist(latest.text);
  let changed = t.latest(latest.mine ? undefined : latest.from, ago(latest.at, now), latestGist);
  let modelled = false; let usage: Brief["usage"];
  if (!happened) {
    const firstGist = gist(first.text);
    happened = `${span}${firstGist && n > 1 ? t.startedWith(first.mine ? undefined : first.from, firstGist) : ""}.`;
    const human = messages.filter((m) => !m.automated && m.text).length;
    if (inp.model && n >= 2 && human >= 2) {
      const key = `${inp.threadId}:${latest.id}:${currentLanguage()}`; // stories are written in the user's language
      const hit = stories.get(key);
      if (hit) { happened = hit.happened; changed = hit.changed; modelled = true; usage = hit.usage; }
      else {
        const story = await modelStory(inp, subject, messages, card, waiting, now);
        if (story) { stories.set(key, story); happened = story.happened; changed = story.changed; modelled = true; usage = story.usage; }
      }
    }
  }

  // ── actions: 1–3 existing capabilities that fit ──
  const actions: BriefActionKind[] = stance === "act" ? ["draft_reply", "open_thread"]
    : stance === "your_call" ? ["draft_reply", "open_thread"]
    : stance === "nudge" ? ["draft_followup", ...(owedToYou ? ["nudge" as const] : []), "keep_waiting"]
    : stance === "wait" ? ["keep_waiting", "open_thread"]
    : [...(card?.reconciled && card.state !== "decided" ? ["resolve_card" as const] : []), "open_thread"];
  return { threadId: inp.threadId, subject, who, target: targetFromThread(inp.index, inp.threadId), messages, latest, latestInbound, card, waiting, dispo, stance, verdict, happened, changed, why, actions: actions.slice(0, 3), decisionId, waitingId: owedToYou?.waitingId, modelled, usage };
}

/** One bounded synthesis call for the story (what happened / what changed). The stance is never the model's to decide. */
async function modelStory(inp: BriefInputs, subject: string, messages: BriefMessage[], card: Decision | undefined, waiting: WaitingItem | undefined, now: number): Promise<{ happened: string; changed: string; usage?: Brief["usage"] } | null> {
  const view: ThreadView = { threadId: inp.threadId, subject, lastAt: messages[messages.length - 1]!.at, decisionId: card?.decisionId, waitingId: waiting?.waitingId, messages: [...messages].reverse().slice(0, 5).map((m) => ({ id: m.id, from: m.from, fromEmail: m.fromEmail, at: m.at, mine: m.mine, inbox: true, body: m.text ? stripQuoted(m.text) : undefined })) };
  const facts: AskFacts = { waiting: waiting ? [waiting] : [], decisions: card ? [card] : [], threads: [view], mySent: [], calendar: [], sources: ["thread in focus"], bodiesFetched: 0, waitingLabels: new Map() };
  const q = "In at most three short sentences, as my assistant: what happened in this conversation, then what the most recent message changed. Do not tell me what to do next.";
  try {
    const res = await synthesize(q, facts, inp.model!.provider, inp.model!.pseudo, { route: "brief", now: () => now });
    // The caller asked both daily limits before offering a model (ask.ts briefFor); the spend is stored here.
    if (inp.user) await recordLegacySpend(inp.user, "legacy.brief", { modelId: res.modelId, inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, costUsd: res.costUsd, latencyMs: res.latencyMs });
    if (!res.answer) return null;
    const text = [res.answer.lead, res.answer.prose].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    const sentences = text.split(/(?<=[.!?])\s+/);
    const cut = sentences.length > 1 ? sentences.length - 1 : 1;
    return { happened: sentences.slice(0, cut).join(" "), changed: sentences.slice(cut).join(" ") || "", usage: { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, costUsd: res.costUsd } };
  } catch { return null; }
}

/* ───────────────────────── answers ───────────────────────── */

const objectOf = (b: Brief) => ({ kind: "thread" as const, id: b.threadId, title: b.subject || A().common.noSubject, subtitle: `${b.latest.from} · ${shortDate(b.latest.at)}`, meta: [A().common.msgCount(b.messages.length), A().brief.stance[b.stance]], threadId: b.threadId });
const evidenceOf = (b: Brief) => b.messages.slice(-4).map((m) => ({ label: `${m.at.slice(0, 10)} · ${m.from}`, detail: gist(m.text, 200) || A().common.bodyNotHeld }));

/** The brief itself: verdict first, then the short story, then what's open. */
export function answerBrief(b: Brief, opts: { prefix?: string } = {}): Answer {
  const open = b.stance === "nothing" ? "" : b.why[0] ? ` ${b.why[0].replace(/\.?$/, ".")}` : "";
  return { lead: `${opts.prefix ? `${opts.prefix} ` : ""}${b.verdict}`, prose: `${b.happened} ${b.changed}${open}`.replace(/\s+/g, " ").trim(), grounding: b.modelled ? "mixed" : "known", evidence: evidenceOf(b), objects: [objectOf(b)], threadId: b.threadId };
}

/** "Why?" — the reasons behind the stance, from the existing logic's own words. */
export function answerWhy(b: Brief): Answer {
  const t = A().brief;
  const reasons = b.why.length ? b.why : [t.noStronger];
  const src = b.card?.reconciled ? t.src.reconciled : b.waiting ? t.src.waiting : b.dispo ? t.src.dispo : t.src.shape;
  return { lead: b.verdict, prose: t.whyProse(reasons.map((r, i) => `${i + 1}. ${r.replace(/\.?$/, ".")}`).join(" "), src), grounding: "known", evidence: evidenceOf(b), threadId: b.threadId };
}

/** "Anything newer?" — later messages in this thread and later mail from the same sender, from the index (no model). */
export function answerNewer(b: Brief, index: IndexedMessage[], focusMessageId?: string, now = Date.now()): Answer {
  const focusAt = (focusMessageId && index.find((m) => m.id === focusMessageId)?.receivedAt) ?? b.latestInbound?.at ?? b.latest.at;
  const inThread = index.filter((m) => m.threadId === b.threadId && m.receivedAt > focusAt).sort((a, b2) => b2.receivedAt.localeCompare(a.receivedAt));
  const senders = new Set(b.messages.filter((m) => !m.mine).map((m) => m.fromEmail.toLowerCase()));
  const elsewhere = index.filter((m) => m.threadId !== b.threadId && !m.sentByMe && senders.has(m.fromEmail.toLowerCase()) && m.receivedAt > focusAt).sort((a, b2) => b2.receivedAt.localeCompare(a.receivedAt)).slice(0, 3);
  const t = A().brief; const c = A().common;
  if (inThread.length === 0 && elsewhere.length === 0) return { lead: t.newerNoLead(shortDate(focusAt)), prose: t.newerNoProse(clip(b.subject, 60), b.who, b.verdict), grounding: "known", evidence: [], threadId: b.threadId };
  const lines = [
    ...inThread.slice(0, 3).map((m) => `• ${t.inThread(m.sentByMe ? undefined : labelOf(m.fromName, m.fromEmail), ago(m.receivedAt, now))}`),
    ...elsewhere.map((m) => `• ${t.elsewhere(labelOf(m.fromName, m.fromEmail), clip(m.subject || c.noSubject, 60), ago(m.receivedAt, now))}`),
  ];
  return { lead: inThread.length ? t.newerYes(inThread.length) : t.newerElsewhere(b.who), prose: lines.join("\n"), objects: [...inThread.slice(0, 2), ...elsewhere.slice(0, 2)].map((m) => ({ kind: "message" as const, id: m.id, title: m.subject || c.noSubject, subtitle: `${m.sentByMe ? c.you : labelOf(m.fromName, m.fromEmail)} · ${shortDate(m.receivedAt)}`, threadId: m.threadId, prompt: c.showMe(clip(m.subject || c.noSubject, 60)) })), grounding: "known", evidence: [], threadId: b.threadId };
}

/** "What would you do?" — the stance as advice, with the reason; never a new capability. */
export function answerAdvice(b: Brief): Answer {
  const t = A().brief;
  const rec = b.stance === "act" ? (b.dispo?.disposition === "reply_needed" ? t.adviceReply : t.adviceGetBack)
    : b.stance === "your_call" ? t.adviceYourCall
    : b.stance === "nudge" ? t.adviceNudge
    : b.stance === "wait" ? t.adviceWait
    : t.adviceNothing;
  return { lead: rec, prose: b.why[0] ? `${b.why[0].replace(/\.?$/, ".")}` : "", grounding: "known", evidence: evidenceOf(b), threadId: b.threadId };
}

/** "Compare with the previous email" — the latest inbound against the one before it: who/when, what each said, what's new. */
export function answerCompare(b: Brief, now = Date.now()): Answer {
  const inbound = b.messages.filter((m) => !m.mine);
  const cur = inbound[inbound.length - 1]; const prev = inbound[inbound.length - 2];
  const t = A().brief; const notHeld = A().common.bodyNotHeld;
  if (!cur || !prev) return { lead: t.compareOnlyLead, prose: t.compareOnlyProse(clip(b.subject, 60), inbound.length, b.messages.length - inbound.length), grounding: "known", evidence: [], threadId: b.threadId };
  const sentences = (t?: string) => (t ? freshText(stripQuoted(t)).replace(/\s+/g, " ").replace(GREETING, "").split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length > 12) : []);
  const prevS = sentences(prev.text); const curS = sentences(cur.text);
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();
  const prevSet = new Set(prevS.map(norm));
  const added = curS.filter((s) => !prevSet.has(norm(s))).slice(0, 3);
  const asks = curS.filter((s) => /\?\s*$|\b(please|could you|can you|let (me|us) know)\b/i.test(s)).slice(0, 2);
  const between = b.messages.filter((m) => m.mine && m.at > prev.at && m.at < cur.at).length;
  const lead = added.length === 0 ? t.compareSame(ago(cur.at, now), ago(prev.at, now)) : t.compareAdds(ago(prev.at, now), ago(cur.at, now), added.length, asks.length > 0);
  const prose = [
    t.previous(prev.from, shortDate(prev.at), gist(prev.text, 180) || notHeld),
    t.latestMsg(cur.from, shortDate(cur.at), gist(cur.text, 180) || notHeld),
    between ? t.between(between) : "",
    added.length ? t.newInLatest(added.map((s) => `“${clip(s, 140)}”`).join(" · ")) : "",
  ].filter(Boolean).join("\n");
  return { lead, prose, grounding: "known", evidence: [prev, cur].map((m) => ({ label: `${m.at.slice(0, 10)} · ${m.from}`, detail: gist(m.text, 220) || notHeld })), threadId: b.threadId };
}
