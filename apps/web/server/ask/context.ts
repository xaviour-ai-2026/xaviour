/**
 * ASK XAVIOUR — bounded retrieval. Structured state first, bodies last.
 *
 * For a resolved target this gathers, from what Xaviour ALREADY holds:
 *   1. structured state — Person card, Waiting items, Today cards (with their
 *      reply disposition / reconciliation), calendar mentions
 *   2. matching threads from the metadata index (subjects, dates, who spoke)
 *   3. bodies for the newest few messages of the newest few threads — from the
 *      working set / draft body cache, with at most ONE bounded Gmail read
 *      (read-only) when they are not held
 * and turns it into (a) `facts` the deterministic answerers use and (b) a
 * pseudonymized, hard-capped payload for the model. Never the whole mailbox.
 */
import type { Decision, Person, WaitingItem } from "@xaviour/core/schemas";
import { stripQuoted } from "../ai/draftContext";
import { fetchMessagesById } from "../google/gmail";
import type { GoogleAccountContext } from "../google/accountContext";
import type { IndexedMessage } from "../pipeline/indexer";
import { heldMessages, holdMessages } from "../pipeline/drafts";
import type { AuthenticatedUser } from "../identity";
import { readState } from "../pipeline/store";
import type { Pseudonymizer } from "../pseudo/pseudonymizer";
import type { NormalizedMessage } from "../types";
import type { AskTarget } from "./resolve";
import { tr } from "../i18n/context";

export const ASK_CONTEXT_LIMITS = {
  threads: 6,
  messagesPerThread: 5,
  bodyChars: 700,
  latestBodyChars: 1400,
  bodyFetch: 10,
  /** Serialized model payload cap (≈3–4k tokens). */
  maxPayloadChars: 14_000,
} as const;

export interface ThreadView {
  threadId: string;
  subject: string;
  lastAt: string;
  /** Newest first. */
  messages: { id: string; from: string; fromEmail: string; at: string; mine: boolean; body?: string; inbox: boolean }[];
  /** Today card / Waiting item bound to this thread, if any. */
  decisionId?: string;
  waitingId?: string;
}

export interface AskFacts {
  target?: AskTarget;
  person?: Person;
  waiting: WaitingItem[];
  decisions: Decision[];
  threads: ThreadView[];
  /** My sent messages (bodies held) to the target — for "did I promise…". */
  mySent: NormalizedMessage[];
  calendar: { title: string; when: string }[];
  /** Where each piece came from — for the report. */
  sources: string[];
  bodiesFetched: number;
  /** Display label per Waiting item when its counterpart name is generic ("support") — the organisation from the thread. */
  waitingLabels: Map<string, string>;
}

const GENERIC_NAME = /^(support|membership|info|hello|team|help|service|billing|admin|contact|noreply|no-reply|care|sales|accounts?)$/i;
/** "support" → "Anthropic" (from the thread's inbound sender); a real name stays as is. */
export function counterpartLabel(w: WaitingItem, index: IndexedMessage[]): string {
  if (!GENERIC_NAME.test(w.counterpart.name.trim()) && w.counterpart.name.includes(" ")) return w.counterpart.name;
  const inbound = index.filter((m) => m.threadId === w.sourceRef.providerConversationId && !m.sentByMe).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))[0];
  if (!inbound) return w.counterpart.name;
  const org = inbound.fromEmail.split("@")[1]?.split(".").find((p) => !["mail", "email", "e", "news", "info", "notify", "em", "m"].includes(p)) ?? "";
  const pretty = org ? org.charAt(0).toUpperCase() + org.slice(1) : "";
  return inbound.fromName && !GENERIC_NAME.test(inbound.fromName) ? inbound.fromName.replace(/\s*\(.*\)$/, "") : pretty || w.counterpart.name;
}

const low = (s: string) => s.toLowerCase();
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

function matchesTarget(t: AskTarget, email: string, name: string): boolean {
  const e = low(email);
  if (t.emails.includes(e)) return true;
  if (t.domain && e.endsWith(`@${t.domain}`)) return true;
  // Organisation label inside a display name ("Harrowby Dublin", "KOBU Energy Support").
  const lbl = low(t.label);
  return lbl.length >= 4 && low(name).split(/[\s,<>()-]+/).includes(lbl);
}

/** Structured state + threads for a target; bodies for the newest few (held or one bounded fetch). */
export async function gatherFacts(target: AskTarget | undefined, opts: { fetchBodies: boolean; myEmail: string; ctx: GoogleAccountContext; user?: AuthenticatedUser }): Promise<AskFacts> {
  const { snapshot, index } = readState(opts.user);
  const L = ASK_CONTEXT_LIMITS;
  const sources: string[] = [];
  const facts: AskFacts = { target, waiting: [], decisions: [], threads: [], mySent: [], calendar: [], sources, bodiesFetched: 0, waitingLabels: new Map() };
  if (!snapshot) return facts;
  const labelWaiting = () => { for (const w of facts.waiting) facts.waitingLabels.set(w.waitingId, counterpartLabel(w, index)); };
  if (!target) {
    facts.waiting = snapshot.waiting; facts.decisions = snapshot.decisions; sources.push("waiting", "today"); labelWaiting();
    return facts;
  }
  const hit = (email: string, name: string) => matchesTarget(target, email, name);
  // Conversations where the target spoke — also how Waiting items keyed to MY reply (sourceRef = my message) are matched.
  const targetThreads = new Set(index.filter((m) => !m.sentByMe && hit(m.fromEmail, m.fromName)).map((m) => m.threadId));

  facts.person = snapshot.people.find((p) => (p.email && hit(p.email, p.name)) || p.personId === target.personId);
  if (facts.person) sources.push("person");
  facts.waiting = snapshot.waiting.filter((w) => hit(w.sourceRef.sender, w.counterpart.name) || targetThreads.has(w.sourceRef.providerConversationId));
  labelWaiting();
  if (facts.waiting.length) sources.push("waiting");
  facts.decisions = snapshot.decisions.filter((d) => hit(d.sourceRef.sender, d.person.name) || (d.company && low(d.company) === low(target.label)));
  if (facts.decisions.length) sources.push("today");
  facts.calendar = snapshot.calendar.items.filter((i) => low(`${i.title} ${i.narrative}`).includes(low(target.label))).map((i) => ({ title: i.title, when: i.timeLabel }));
  if (facts.calendar.length) sources.push("calendar");

  // Threads: every conversation where the target spoke (index), newest first, plus my messages in them.
  const threadIds = new Set(targetThreads);
  for (const d of facts.decisions) threadIds.add(d.sourceRef.providerConversationId);
  for (const w of facts.waiting) threadIds.add(w.sourceRef.providerConversationId);
  const held = heldMessages(opts.user);
  const byThread = new Map<string, IndexedMessage[]>();
  for (const m of index) if (threadIds.has(m.threadId)) byThread.set(m.threadId, [...(byThread.get(m.threadId) ?? []), m]);
  // Held bodies may include messages the index hasn't caught up with yet.
  for (const m of held) if (threadIds.has(m.threadId) && !byThread.get(m.threadId)?.some((x) => x.id === m.id)) byThread.set(m.threadId, [...(byThread.get(m.threadId) ?? []), { id: m.id, threadId: m.threadId, fromName: m.from.name, fromEmail: m.from.email, subject: m.subject, receivedAt: m.receivedAt, inInbox: m.labelIds.includes("INBOX"), unread: false, sentByMe: m.isSentByMe, hasListUnsubscribe: m.hasListUnsubscribe, isFromNoReply: m.isFromNoReply, labelIds: m.labelIds, category: "human" }]);
  // Threads bound to a Today card / Waiting item are kept first (they ARE the state); the rest newest-first up to the cap.
  const bound = new Set([...facts.decisions.map((d) => d.sourceRef.providerConversationId), ...facts.waiting.map((w) => w.sourceRef.providerConversationId)]);
  const threads = [...byThread.entries()].map(([threadId, ms]) => ({ threadId, ms: ms.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)) })).sort((a, b) => Number(bound.has(b.threadId)) - Number(bound.has(a.threadId)) || b.ms[0]!.receivedAt.localeCompare(a.ms[0]!.receivedAt)).slice(0, L.threads);
  if (threads.length) sources.push(`index:${threads.length} threads`);

  // Bodies: held first; otherwise ONE bounded read-only fetch for the newest messages we lack.
  const wantIds = threads.flatMap((t) => t.ms.slice(0, L.messagesPerThread).map((m) => m.id));
  const haveIds = new Set(held.map((m) => m.id));
  const missing = wantIds.filter((id) => !haveIds.has(id)).slice(0, L.bodyFetch);
  let bodies = held;
  if (opts.fetchBodies && missing.length) {
    const fetched = await fetchMessagesById(opts.ctx, missing, opts.myEmail);
    holdMessages(fetched, opts.user);
    bodies = heldMessages(opts.user);
    facts.bodiesFetched = fetched.length;
    sources.push(`gmail:${fetched.length} bodies (read-only)`);
  }
  const bodyOf = new Map(bodies.map((m) => [m.id, m]));
  facts.threads = threads.map(({ threadId, ms }) => ({
    threadId, subject: ms[0]!.subject, lastAt: ms[0]!.receivedAt,
    decisionId: facts.decisions.find((d) => d.sourceRef.providerConversationId === threadId)?.decisionId,
    waitingId: facts.waiting.find((w) => w.sourceRef.providerConversationId === threadId)?.waitingId,
    messages: ms.slice(0, L.messagesPerThread).map((m) => ({ id: m.id, from: m.sentByMe ? tr().answers.common.you : m.fromName || m.fromEmail, fromEmail: m.fromEmail, at: m.receivedAt, mine: m.sentByMe, inbox: m.inInbox, body: bodyOf.get(m.id) ? stripQuoted(bodyOf.get(m.id)!.bodyText) : undefined })),
  }));
  if (facts.threads.some((t) => t.messages.some((m) => m.body))) sources.push("bodies");
  facts.mySent = bodies.filter((m) => m.isSentByMe && (threadIds.has(m.threadId) || m.to.some((to) => hit(to, "")))).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, 8);
  if (facts.mySent.length) sources.push("sent");
  return facts;
}

/* ───────────────────────── model payload ───────────────────────── */

export interface AskModelPayload {
  question: string;
  today: string;
  target: { label: string; kind: "person" | "organisation" } | null;
  structured: {
    relationship: string | null;
    waiting: string[];
    todayCards: string[];
    calendar: string[];
  };
  threads: { ref: string; subject: string; messages: { ref: string; from: string; at: string; body: string }[] }[];
}

/**
 * Pseudonymized, hard-capped payload — the ONLY thing the model sees. Bodies are
 * clipped; the newest message of the newest thread keeps the most; oldest threads
 * are dropped first when over the cap.
 */
export function buildModelPayload(question: string, facts: AskFacts, pseudo: Pseudonymizer, now = new Date()): { payload: AskModelPayload; refs: Map<string, { threadId: string; messageId?: string }>; truncated: boolean } {
  const L = ASK_CONTEXT_LIMITS;
  const scrub = (s: string) => pseudo.scrubText(s);
  const refs = new Map<string, { threadId: string; messageId?: string }>();
  const tok = (email: string, name: string) => (email ? pseudo.tokenFor({ name, email }) : pseudo.tokenForName(name));
  // Register every participant BEFORE scrubbing any text, so the question / subjects / target label scrub to the same tokens.
  for (const t of facts.threads) for (const m of t.messages) if (!m.mine) tok(m.fromEmail, m.from);
  if (facts.target) { for (const e of facts.target.emails) tok(e, facts.target.label); if (facts.target.emails.length !== 1) pseudo.tokenForName(facts.target.label); }
  if (facts.person?.email) tok(facts.person.email, facts.person.name);
  const p = facts.person;
  const payload: AskModelPayload = {
    question: scrub(question),
    today: now.toISOString().slice(0, 10),
    target: facts.target ? { label: scrub(facts.target.label), kind: facts.target.emails.length > 1 || (facts.target.domain && !facts.target.personId) ? "organisation" : "person" } : null,
    structured: {
      relationship: p ? scrub(`${p.trustLabel}. ${p.narrative}${p.company ? ` Company: ${p.company}.` : ""} ${p.messageCount ?? "?"} messages, last ${p.lastSeenAt?.slice(0, 10) ?? "?"}.`) : null,
      waiting: facts.waiting.map((w) => scrub(`[${w.direction === "owed_to_you" ? "they owe you" : "you owe them"} · since ${w.waitingSince.slice(0, 10)} · ${w.state}] ${w.subject}: ${w.narrative}`)),
      todayCards: facts.decisions.map((d) => scrub(`[${d.state}${d.replyDisposition ? ` · ${d.replyDisposition.disposition}` : ""}${d.reconciled ? ` · reconciled(${d.reconciled.strength}): ${d.reconciled.why}` : ""}] ${d.headline} — ${d.narrative}`)),
      calendar: facts.calendar.map((c) => scrub(`${c.when} ${c.title}`)),
    },
    threads: facts.threads.map((t, ti) => {
      const tref = `t${ti + 1}`;
      refs.set(tref, { threadId: t.threadId });
      return {
        ref: tref, subject: scrub(t.subject),
        messages: t.messages.map((m, mi) => {
          const ref = `${tref}.m${mi + 1}`;
          refs.set(ref, { threadId: t.threadId, messageId: m.id });
          const limit = ti === 0 && mi === 0 ? L.latestBodyChars : L.bodyChars;
          return { ref, from: m.mine ? "ME" : tok(m.fromEmail, m.from), at: m.at.slice(0, 16), body: scrub(clip(m.body ?? "(body not held — subject only)", limit)) };
        }),
      };
    }),
  };
  let truncated = false;
  let s = JSON.stringify(payload);
  while (s.length > L.maxPayloadChars && payload.threads.length > 1) { payload.threads.pop(); truncated = true; s = JSON.stringify(payload); }
  while (s.length > L.maxPayloadChars && payload.threads[0] && payload.threads[0].messages.length > 1) { payload.threads[0].messages.pop(); truncated = true; s = JSON.stringify(payload); }
  if (s.length > L.maxPayloadChars && payload.threads[0]?.messages[0]) { payload.threads[0].messages[0].body = clip(payload.threads[0].messages[0].body, 600); truncated = true; }
  return { payload, refs, truncated };
}
