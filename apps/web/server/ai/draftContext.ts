/**
 * DRAFT CONTEXT ASSEMBLER — deterministic, bounded, pseudonymized.
 *
 * Builds the ONLY thing the drafting model sees for one reply-worthy thread:
 *   · the thread (newest ≤6 messages, bodies clipped)
 *   · the latest inbound message (the one being answered)
 *   · my own earlier replies in that thread
 *   · commitments/deadlines Xaviour already knows (Waiting items, actionable
 *     facts) that mention this person/domain
 *   · relationship context already on the Person card
 *   · a SMALL set of Sent examples showing how I normally write in a similar
 *     situation — picked by similarity (same person → same domain → similar
 *     subject words), each clipped, never the whole mailbox
 *   · a lightweight style sketch derived from those examples (concise/detailed,
 *     direct/warm, greeting, sign-off) — no permanent tone profile
 * Everything runs through the Pseudonymizer; digit runs become [NUM]. A hard
 * character cap bounds the payload. No I/O here — pure over what store holds.
 */
import type { Person, WaitingItem } from "@xaviour/core/schemas";
import type { NormalizedMessage } from "../types";
import type { IndexedMessage } from "../pipeline/indexer";
import type { Pseudonymizer } from "../pseudo/pseudonymizer";

export const DRAFT_LIMITS = {
  threadMessages: 6,
  threadBodyChars: 900,
  latestBodyChars: 2000,
  sentExamples: 3,
  sentExampleChars: 600,
  commitments: 4,
  /** Hard cap on the serialized payload (≈2.5–3.5k tokens). */
  maxPayloadChars: 11_000,
} as const;

export interface DraftContext {
  /** Token for the person being answered (PERSON_n). */
  counterpart: string;
  counterpartDomain: string;
  subject: string;
  relationship: string;
  thread: { from: string; at: string; mine: boolean; body: string }[];
  latest: { from: string; at: string; body: string };
  myEarlierReplies: { at: string; body: string }[];
  commitments: string[];
  sentExamples: { to: string; subject: string; body: string; why: string }[];
  style: StyleSketch;
}

export interface StyleSketch {
  length: "concise" | "detailed" | "mixed";
  warmth: "direct" | "warm" | "mixed";
  greeting: string | null;
  signoff: string | null;
  register: string;
}

const STOP = new Set("re fwd fw the and for your you with from this that have will been about what when where which their there here just into over under only more most some such than then them they those very yours please thanks thank hello hi regards best kind".split(" "));
const words = (t: string) => new Set(t.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 4 && !STOP.has(w)));
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
/** Strip quoted history / signatures so examples and bodies carry only what was actually written. */
export function stripQuoted(body: string): string {
  const lines = body.split(/\r?\n/);
  const out: string[] = [];
  for (const l of lines) {
    if (/^(on .{6,80} wrote:|from: |sent from my |-----original message|_{8,}|>)/i.test(l.trim())) break;
    out.push(l);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Lightweight style read over a few of my Sent bodies — never a stored profile. */
export function sketchStyle(bodies: string[]): StyleSketch {
  if (bodies.length === 0) return { length: "mixed", warmth: "mixed", greeting: null, signoff: null, register: "plain" };
  const lens = bodies.map((b) => b.split(/\s+/).length);
  const avg = lens.reduce((a, b) => a + b, 0) / lens.length;
  const warmHits = bodies.filter((b) => /\b(hope you|thanks so much|really appreciate|lovely|great to|happy to|looking forward)\b/i.test(b)).length;
  const greet = bodies.map((b) => b.match(/^\s*(hi|hello|hey|dear|good (morning|afternoon))\b/i)?.[1]).filter(Boolean).map((g) => `${g} <name>,`) as string[];
  // Sign-off may be followed by a name line ("Thanks,\nAlexander") — allow up to two short trailing lines.
  const sign = bodies.map((b) => b.match(/\n\s*(thanks( a lot| so much)?|thank you|best( regards)?|kind regards|regards|cheers|talk soon|many thanks)[,!.]?\s*(\n[^\n]{0,40}){0,2}\s*$/i)?.[1]?.trim()).filter(Boolean) as string[];
  const mode = (xs: string[]) => xs.length ? [...xs.reduce((m, x) => m.set(x.toLowerCase(), (m.get(x.toLowerCase()) ?? 0) + 1), new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1])[0]![0] : null;
  const informal = bodies.filter((b) => /\b(cheers|hey|thx|no worries|sounds good)\b/i.test(b)).length;
  return {
    length: avg < 45 ? "concise" : avg > 110 ? "detailed" : "mixed",
    warmth: warmHits >= Math.ceil(bodies.length / 2) ? "warm" : warmHits === 0 ? "direct" : "mixed",
    greeting: mode(greet),
    signoff: mode(sign),
    register: informal >= Math.ceil(bodies.length / 2) ? "informal" : "professional-plain",
  };
}

export interface AssembleInput {
  /** The inbound message being answered (real, un-scrubbed — scrubbing happens here). */
  target: NormalizedMessage;
  /** Every message we hold with bodies (working set) — thread + Sent candidates come from here. */
  messages: NormalizedMessage[];
  /** Metadata index (for Sent-example candidates whose bodies we don't hold: used for ranking only). */
  index: IndexedMessage[];
  waiting: WaitingItem[];
  person?: Person;
  pseudo: Pseudonymizer;
  myEmail: string;
}

export interface AssembleReport {
  context: DraftContext;
  /** What was chosen and why — for the validation report, never sent to the model. */
  trace: { threadMsgs: number; sentExamples: { id: string; subject: string; why: string }[]; commitments: number; payloadChars: number; truncated: boolean; widened?: number };
}

/**
 * Communication situation of a message — a coarse, generic read used ONLY to rank
 * Sent examples by "same kind of situation" (XAV-11). Not a product category.
 */
export type Situation = "scheduling" | "payment" | "complaint" | "request" | "thanks" | "update" | "other";
const SITUATION_RE: [Situation, RegExp][] = [
  ["complaint", /\b(complain|disappoint|unacceptable|escalat|refund|dispute|poor (service|support|experience)|not (happy|satisfied)|withdraw)\b/i],
  ["payment", /\b(invoice|payment|paid|pay|deposit|receipt|charge|fee|refund|amount|€|eur|\$)\b/i],
  ["scheduling", /\b(meet|meeting|call|schedule|reschedule|appointment|availab|slot|time (works|suits)|calendar|book(ing)?|visit|tomorrow|next week|monday|tuesday|wednesday|thursday|friday)\b/i],
  ["request", /\b(could you|can you|would you|please (send|confirm|let me know|provide|share)|let me know|send (me|us|over)|confirm|question|asking|request)\b/i],
  ["thanks", /\b(thank(s| you)|appreciate|great,? thanks|perfect|sounds good|noted)\b/i],
  ["update", /\b(update|fyi|heads up|just to let you know|following up|status|progress)\b/i],
];
export function situationOf(text: string): Situation {
  const t = stripQuoted(text).slice(0, 1500);
  for (const [k, re] of SITUATION_RE) if (re.test(t)) return k;
  return "other";
}

/**
 * Rank my Sent messages by similarity to the situation; returns the top N with the reason each was picked.
 * Priority (locked 2026-08-19): same person / existing relationship → same organisation/domain →
 * same communication situation (+ shared subject/topic words) → recency. 3 examples, each clipped to 600 chars.
 */
export function pickSentExamples(target: NormalizedMessage, mine: NormalizedMessage[], n = DRAFT_LIMITS.sentExamples): { msg: NormalizedMessage; why: string; score: number }[] {
  const domain = target.from.email.split("@")[1]?.toLowerCase() ?? "";
  const subjWords = words(target.subject);
  const bodyWords = words(target.bodyText.slice(0, 1500));
  const situation = situationOf(`${target.subject}\n${target.bodyText}`);
  const dayMs = 864e5;
  return mine
    .filter((m) => m.id !== target.id && stripQuoted(m.bodyText).length >= 40)
    .map((m) => {
      const toSame = m.to.some((t) => t.toLowerCase().includes(target.from.email.toLowerCase()));
      const toDomain = m.to.some((t) => t.toLowerCase().endsWith(`@${domain}`));
      const sw = [...words(m.subject)].filter((w) => subjWords.has(w)).length;
      const bw = [...words(m.bodyText.slice(0, 1500))].filter((w) => bodyWords.has(w)).length;
      const sameSituation = situation !== "other" && situationOf(`${m.subject}\n${m.bodyText}`) === situation;
      const sameThread = m.threadId === target.threadId;
      // Tiers are non-overlapping: person (100) > organisation (60) > situation (30) + topic words (≤20) > recency (≤10 within 90 days).
      const ageDays = Math.max(0, (Date.parse(target.receivedAt) - Date.parse(m.receivedAt)) / dayMs);
      const recency = Math.max(0, 10 - ageDays / 9);
      const score = (toSame ? 100 : 0) + (toDomain && !toSame ? 60 : 0) + (sameSituation ? 30 : 0) + Math.min(12, sw * 6) + Math.min(8, bw * 2) + recency;
      const why = toSame ? "reply to the same person" : toDomain ? "reply to the same organisation" : sameSituation ? `same kind of situation (${situation})` : sw > 0 ? "similar subject" : bw > 0 ? "similar topic" : "recent reply";
      return { msg: m, why, score: sameThread ? -1 : score }; // same-thread replies are supplied separately as myEarlierReplies
    })
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score || b.msg.receivedAt.localeCompare(a.msg.receivedAt))
    .slice(0, n);
}

/**
 * Widening (XAV drafting calibration, 2026-08-20): when the HELD Sent pool has no
 * same-person / same-organisation example, rank Sent candidates from the metadata
 * index — recipient inferred from each thread's latest inbound sender, plus
 * subject words, subject-level situation and recency — so a few older relevant
 * replies can be fetched (bounded, read-only) before the locked picker runs.
 * Pure: no I/O here; the caller fetches. Same tier order as pickSentExamples.
 */
export function rankSentCandidates(target: NormalizedMessage, index: IndexedMessage[], excludeIds: Set<string>, n = 6): { id: string; threadId: string; subject: string; receivedAt: string; score: number; why: string }[] {
  const email = target.from.email.toLowerCase();
  const domain = email.split("@")[1] ?? "";
  const subjWords = words(target.subject);
  const situation = situationOf(`${target.subject}
${target.bodyText}`);
  // Thread → the counterpart of that conversation (latest inbound sender).
  const threadSender = new Map<string, { email: string; domain: string; at: string }>();
  for (const m of index) {
    if (m.sentByMe) continue;
    const cur = threadSender.get(m.threadId);
    if (!cur || m.receivedAt > cur.at) { const e = m.fromEmail.toLowerCase(); threadSender.set(m.threadId, { email: e, domain: e.split("@")[1] ?? "", at: m.receivedAt }); }
  }
  const dayMs = 864e5;
  return index
    .filter((m) => m.sentByMe && m.threadId !== target.threadId && !excludeIds.has(m.id))
    .map((m) => {
      const to = threadSender.get(m.threadId);
      const toSame = to?.email === email;
      const toDomain = !toSame && !!domain && to?.domain === domain;
      const sw = [...words(m.subject)].filter((w) => subjWords.has(w)).length;
      const sameSituation = situation !== "other" && situationOf(m.subject) === situation; // subject-level only (no body yet)
      const ageDays = Math.max(0, (Date.parse(target.receivedAt) - Date.parse(m.receivedAt)) / dayMs);
      const recency = Math.max(0, 10 - ageDays / 90); // gentle: a year-old same-person reply still wins over nothing
      const score = (toSame ? 100 : 0) + (toDomain ? 60 : 0) + Math.min(12, sw * 6) + (sameSituation ? 15 : 0) + recency;
      const why = toSame ? "past reply to the same person" : toDomain ? "past reply to the same organisation" : sw > 0 ? "similar subject" : sameSituation ? `same kind of situation (${situation})` : "recent";
      return { id: m.id, threadId: m.threadId, subject: m.subject, receivedAt: m.receivedAt, score, why };
    })
    .filter((x) => x.score >= 15) // pure recency never justifies a fetch
    .sort((a, b) => b.score - a.score || b.receivedAt.localeCompare(a.receivedAt))
    .slice(0, n);
}

/** The held pool is weak when no example reaches the organisation tier (same person = 100, same org = 60). */
export function sentPoolIsWeak(examples: { score: number }[]): boolean {
  return (examples[0]?.score ?? 0) < 60;
}

export function assembleDraftContext(input: AssembleInput): AssembleReport {
  const { target, messages, waiting, person, pseudo, myEmail } = input;
  const L = DRAFT_LIMITS;
  const threadMsgs = messages.filter((m) => m.threadId === target.threadId).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt)).slice(-L.threadMessages);
  const mine = messages.filter((m) => m.isSentByMe);
  const examples = pickSentExamples(target, mine);
  const tok = (p: { name: string; email: string }) => pseudo.tokenFor(p);
  const scrub = (s: string) => pseudo.scrubText(s);
  const counterpart = tok(target.from);
  const domain = target.from.email.split("@")[1] ?? "";

  const commitments = waiting
    .filter((w) => w.sourceRef.sender.toLowerCase() === target.from.email.toLowerCase() || w.counterpart.name === target.from.name)
    .slice(0, L.commitments)
    .map((w) => scrub(`${w.direction === "owed_to_you" ? "They owe you" : "You owe them"}: “${w.subject}” — ${w.narrative}`));

  const relationship = person
    ? scrub(`${person.trustLabel}. ${person.narrative}${person.company ? ` Company: ${person.company}.` : ""}${person.topics?.length ? ` Topics: ${person.topics.join(", ")}.` : ""}`)
    : "No prior relationship on record.";

  const context: DraftContext = {
    counterpart,
    counterpartDomain: domain,
    subject: scrub(target.subject),
    relationship,
    thread: threadMsgs.map((m) => ({ from: m.isSentByMe ? "ME" : tok(m.from), at: m.receivedAt.slice(0, 16), mine: m.isSentByMe, body: scrub(clip(stripQuoted(m.bodyText), L.threadBodyChars)) })),
    latest: { from: counterpart, at: target.receivedAt.slice(0, 16), body: scrub(clip(stripQuoted(target.bodyText), L.latestBodyChars)) },
    myEarlierReplies: threadMsgs.filter((m) => m.isSentByMe).map((m) => ({ at: m.receivedAt.slice(0, 16), body: scrub(clip(stripQuoted(m.bodyText), L.threadBodyChars)) })),
    commitments,
    sentExamples: examples.map(({ msg, why }) => ({ to: msg.to[0] ? tok({ name: "", email: msg.to[0] }) : "PERSON_?", subject: scrub(msg.subject), body: scrub(clip(stripQuoted(msg.bodyText), L.sentExampleChars)), why })),
    style: sketchStyle([...examples.map((e) => stripQuoted(e.msg.bodyText)), ...threadMsgs.filter((m) => m.isSentByMe).map((m) => stripQuoted(m.bodyText))]),
  };
  void myEmail;

  // Hard cap: trim oldest thread messages, then examples, until it fits.
  let truncated = false;
  let payload = JSON.stringify(context);
  while (payload.length > L.maxPayloadChars && (context.thread.length > 2 || context.sentExamples.length > 1)) {
    truncated = true;
    if (context.thread.length > 2) context.thread.shift(); else context.sentExamples.pop();
    payload = JSON.stringify(context);
  }
  if (payload.length > L.maxPayloadChars) { truncated = true; context.latest.body = clip(context.latest.body, Math.max(400, context.latest.body.length - (payload.length - L.maxPayloadChars))); payload = JSON.stringify(context); }

  return { context, trace: { threadMsgs: threadMsgs.length, sentExamples: examples.map((e) => ({ id: e.msg.id, subject: e.msg.subject, why: e.why })), commitments: commitments.length, payloadChars: payload.length, truncated } };
}
