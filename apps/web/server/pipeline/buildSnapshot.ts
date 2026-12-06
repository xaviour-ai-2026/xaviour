/**
 * Pure builders: classified messages → the exact shapes the UI contract uses.
 * All copy is generated on pseudonymized tokens, then re-identified via the
 * Pseudonymizer so real names only appear at the display boundary.
 * Nothing here mutates Gmail — every "action" is a local proposal.
 */
import type {
  ActivityEvent,
  CalendarDay,
  Decision,
  Person,
  PersonRef,
  ReviewItem,
  Signal,
  SourceRef,
  TidyPlan,
  TodaySummary,
  WaitingItem,
} from "@xaviour/core/schemas";
import type { ClassifiedMessage, NormalizedMessage } from "../types";
import type { Pseudonymizer } from "../pseudo/pseudonymizer";
import type { CalendarEvent } from "../google/calendar";
import type { IndexedMessage, IndexProgress } from "./indexer";
import { dayLabel as appDayLabel, timeLabel as appTimeLabel, zonedDate } from "../time/appTimezone";
import type { PreferenceStore } from "./preferences";
import { reconcileReply } from "./reconcile";
import { replyDisposition } from "./replyDisposition";
import type { MessageMetadata } from "../google/gmail";
import { tr, currentDateLocale, currentLanguage } from "../i18n/context";

export interface Classified {
  msg: NormalizedMessage;
  cls: ClassifiedMessage;
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .map((p) => p[0]?.toUpperCase() ?? "")
    .join("")
    .slice(0, 3) || "?";
}

function sourceRef(m: NormalizedMessage): SourceRef {
  return {
    providerMessageId: m.id,
    providerConversationId: m.threadId,
    sender: m.from.email,
    receivedAt: m.receivedAt,
  };
}

function personRef(m: NormalizedMessage, role: string): PersonRef {
  return {
    personId: `p-${m.from.email}`,
    name: m.from.name,
    role,
    initials: initials(m.from.name),
  };
}

function ago(iso: string): string {
  const h = Math.max(0, (Date.now() - Date.parse(iso)) / 36e5), t = tr().snapshot.ago;
  if (h < 1) return t.justNow;
  if (h < 24) return t.hours(Math.round(h));
  return t.days(Math.round(h / 24));
}

/**
 * Human "needs your answer" cards. Reconciliation: a message of MINE later in
 * the same thread means it is already answered — the card then offers to
 * clear itself instead of asking for a reply that was already sent.
 */
export function buildDecisions(items: Classified[], pseudo: Pseudonymizer, corpus: MessageMetadata[] = [], bodies: NormalizedMessage[] = [], prefs?: PreferenceStore): Decision[] {
  const t = tr().snapshot.decision, rp = t.replied, pd = t.pending;
  return items.map(({ msg, cls }) => {
    // Reply gating: evaluated on the real thread bodies we hold + sender reply history from the index.
    const thread = bodies.filter((m) => m.threadId === msg.threadId);
    const sender = msg.from.email.toLowerCase();
    const byThread = new Map<string, MessageMetadata[]>();
    for (const m of corpus) byThread.set(m.threadId, [...(byThread.get(m.threadId) ?? []), m]);
    let inbound = 0, answered = 0;
    for (const ms of byThread.values()) for (const m of ms) { if (m.sentByMe || m.fromEmail.toLowerCase() !== sender) continue; inbound++; if (ms.some((x) => x.sentByMe && x.receivedAt > m.receivedAt)) answered++; }
    const dispo = replyDisposition({ latest: msg, thread: thread.length ? thread : [msg], history: { inbound, answered }, repliedAfter: !!reconcileReply(msg, corpus) });
    const replyDispositionField = { disposition: dispo.disposition, why: dispo.why, commitment: dispo.commitment };
    const ageDays = Math.floor((Date.now() - Date.parse(msg.receivedAt)) / 864e5);
    const urgent = /today/i.test(cls.extracted.urgency ?? "");
    // extracted.urgency is the classifier's English key; the card shows its localized form.
    const urgencyText = urgent ? pd.urgencyToday : pd.urgencyMoment;
    const rule = prefs?.space(msg.from.email) === "today";
    const replied = reconcileReply(msg, corpus);
    const topic = msg.subject.replace(/^(re|fwd?):\s*/i, "").slice(0, 70);
    const lead = replied ? t.alreadyReplied(msg.from.name, topic, ago(replied.receivedAt)) : t.waitingOnAnswer(msg.from.name, topic);
    const context = [replied ? t.theyWroteYouReplied(ago(msg.receivedAt), ago(replied.receivedAt)) : t.wrote(ago(msg.receivedAt)), cls.reasons[0] ?? null, rule ? t.ruleToday : null].filter(Boolean).join(" · ") + ".";
    if (replied) {
      return {
        decisionId: `d-${msg.id}`, state: "pending" as const, person: personRef(msg, tr().snapshot.roles.contact),
        urgency: rp.urgency, kicker: rp.kicker, headline: msg.subject,
        narrative: pseudo.reidentify(rp.narrative(pseudo.tokenFor(msg.from), ago(msg.receivedAt), ago(replied.receivedAt))),
        workSteps: [...rp.workSteps],
        recommendedAction: { title: rp.recommend, buttonLabel: rp.clear, outcome: rp.clearOutcome },
        alternatives: [{ key: "later", title: rp.keepTitle, detail: rp.keepDetail }],
        nextUp: "", confidence: cls.confidence,
        reasons: [{ title: t.whyHere, detail: cls.reasons[0] ?? t.directQuestion }, { title: rp.whyResolved, detail: rp.sameThread(ago(replied.receivedAt)) }],
        evidenceExcerpt: msg.snippet.slice(0, 160), sourceRef: sourceRef(msg), lead, context,
        chip: { tone: "calm", label: rp.chip }, company: companyOf(msg.from.email, msg.from.name), family: "reply",
        facts: [{ label: t.asked, value: ago(msg.receivedAt) }, { label: rp.yourReply, value: rp.sent(ago(replied.receivedAt)) }, { label: t.whyHere, value: cls.reasons[0] ?? t.directQuestion }],
        primary: { key: "handled", label: rp.clear, outcome: rp.clearOutcome, opensOriginal: false },
        secondary: { key: "delegate", label: rp.watch, outcome: rp.watchOutcome, opensOriginal: false },
        hasDraft: false,
        related: [{ label: rp.viewReply, subject: replied.subject, receivedAt: replied.receivedAt, providerConversationId: replied.threadId, providerMessageId: replied.id }],
        reconciled: { strength: "confirmed", why: rp.sameThreadShort(ago(replied.receivedAt)) },
        replyDisposition: replyDispositionField,
      };
    }
    return {
      decisionId: `d-${msg.id}`,
      state: "pending" as const,
      person: personRef(msg, tr().snapshot.roles.contact),
      urgency: urgencyText,
      kicker: pd.kicker,
      headline: msg.subject,
      narrative: pseudo.reidentify(`${pd.narrative(pseudo.tokenFor(msg.from), ago(msg.receivedAt))} ${msg.snippet.slice(0, 140)}`),
      workSteps: [...pd.workSteps],
      recommendedAction: { title: pd.recommend, buttonLabel: pd.replyInGmail, outcome: pd.recommendOutcome },
      alternatives: [
        { key: "later", title: pd.laterToday, detail: pd.laterDetail },
        { key: "delegate", title: pd.park, detail: pd.parkDetail },
      ],
      nextUp: "",
      confidence: cls.confidence,
      reasons: cls.reasons.map((r) => ({ title: t.whyHere, detail: r })),
      evidenceExcerpt: msg.snippet.slice(0, 160),
      sourceRef: sourceRef(msg),
      lead, context,
      chip: urgent ? { tone: "now", label: pd.urgencyToday } : { tone: "calm", label: ageDays === 0 ? pd.waitingToday : pd.waitingDays(ageDays) },
      company: companyOf(msg.from.email, msg.from.name), family: "reply",
      facts: [{ label: t.asked, value: ago(msg.receivedAt) }, { label: t.whyHere, value: cls.reasons[0] ?? t.directQuestion }, ...(cls.extracted.urgency ? [{ label: pd.urgency, value: urgencyText }] : [])],
      // No draft/send capability exists: the honest primary is to reply in Gmail; nothing is sent by Xaviour.
      primary: { key: "recommended", label: pd.replyInGmail, outcome: pd.replyOutcome, opensOriginal: true },
      secondary: { key: "later", label: pd.laterToday, outcome: pd.laterOutcome, opensOriginal: false },
      hasDraft: false,
      replyDisposition: replyDispositionField,
    };
  });
}

export function buildReviewItems(items: Classified[]): ReviewItem[] {
  const t = tr().snapshot.review;
  return items.map(({ msg, cls }) => {
    const belief = t.belief(msg.from.name);
    const recommendation = t.recommendation;
    const why = `${cls.reasons[0] ?? t.ambiguous}. ${t.received(ago(msg.receivedAt))}`;
    return {
      reviewId: `r-${msg.id}`,
      state: "open" as const,
      subject: `${msg.from.name} · ${msg.subject}`,
      reason: t.reason,
      question: belief,
      narrative: recommendation,
      confidence: cls.confidence,
      evidence: why,
      belief, recommendation, why, learnable: true,
      thinks: t.thinks, meta: `${ago(msg.receivedAt)} · ${msg.from.email}`,
      choices: [
        { key: "needs_me", ...t.needsMe },
        { key: "just_fyi", ...t.justFyi },
      ],
      sourceRef: sourceRef(msg),
    };
  });
}

/**
 * Threads where the user sent the last message and got silence ≥ 24h.
 * `index` (full metadata index) is the truth for "did they come back?": the
 * working set is a bounded subset, so a thread's newer inbound reply may be
 * missing from `all` — without this check a false "they owe you" item appears
 * (found in E2E UAT 2026-08-20: Fin's canned reply was outside the body set).
 */
export function buildWaiting(all: NormalizedMessage[], index: { threadId: string; receivedAt: string; sentByMe: boolean }[] = []): WaitingItem[] {
  const newestInThread = new Map<string, { receivedAt: string; sentByMe: boolean }>();
  for (const m of index) {
    const cur = newestInThread.get(m.threadId);
    if (!cur || m.receivedAt > cur.receivedAt) newestInThread.set(m.threadId, { receivedAt: m.receivedAt, sentByMe: m.sentByMe });
  }
  const byThread = new Map<string, NormalizedMessage[]>();
  for (const m of all) {
    byThread.set(m.threadId, [...(byThread.get(m.threadId) ?? []), m]);
  }
  const out: WaitingItem[] = [];
  const t = tr().snapshot;
  for (const msgs of byThread.values()) {
    const sorted = [...msgs].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    const last = sorted[sorted.length - 1];
    if (!last || !last.isSentByMe) continue;
    // The index knows the whole thread: if its newest message is inbound (or newer than what we hold and not mine), they DID come back.
    const newest = newestInThread.get(last.threadId);
    if (newest && !newest.sentByMe && newest.receivedAt >= last.receivedAt) continue;
    // Counterpart: an inbound message in the set, or — when the thread's
    // inbound half predates the fetch window — the recipient of my own mail.
    const counterpartMsg = sorted.find((m) => !m.isSentByMe);
    const counterpartEmail = counterpartMsg?.from.email ?? last.to[0];
    if (!counterpartEmail) continue;
    const counterpartName = counterpartMsg?.from.name ?? counterpartEmail.split("@")[0] ?? counterpartEmail;
    const silentHours = (Date.now() - Date.parse(last.receivedAt)) / 36e5;
    if (silentHours < 24) continue;
    const aging = silentHours > 96 ? "overdue" : silentHours > 48 ? "warming" : "calm";
    out.push({
      waitingId: `w-${last.threadId}`,
      direction: "owed_to_you",
      state: "watching",
      aging,
      counterpart: counterpartMsg
        ? personRef(counterpartMsg, t.roles.contact)
        : {
            personId: `p-${counterpartEmail}`,
            name: counterpartName,
            role: t.roles.contact,
            initials: initials(counterpartName),
          },
      subject: last.subject,
      narrative: t.waiting.narrative(ago(last.receivedAt), counterpartName),
      waitingSince: last.receivedAt,
      nextStep: {
        at: new Date(Date.now() + 24 * 36e5).toISOString(),
        description: t.waiting.nudgeTomorrow,
      },
      draftedNudge: t.waiting.nudge(counterpartName.split(" ")[0] ?? counterpartName, last.subject),
      sourceRef: sourceRef(last),
    });
  }
  return out.slice(0, 8);
}

/**
 * Relationship cards from the FULL metadata index — real correspondence
 * history (who, how often, how recent), not just this fortnight's fetch.
 */
export function buildPeople(humans: IndexedMessage[], waitingOnEmails: Set<string> = new Set(), limit = 40, myThreads: Set<string> = new Set(), prefs?: PreferenceStore): Person[] {
  const byEmail = new Map<string, IndexedMessage[]>();
  for (const m of humans) byEmail.set(m.fromEmail, [...(byEmail.get(m.fromEmail) ?? []), m]);
  const people = [...byEmail.entries()]
    .map(([email, msgs]) => ({ email, msgs: msgs.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)) }))
    // ≥2 messages = a relationship; one-offs are reachable via search.
    .filter((p) => p.msgs.length >= 2 || waitingOnEmails.has(p.email))
    .map(({ email, msgs }) => personFrom(email, msgs, waitingOnEmails, myThreads, prefs));
  // Ranked by relationship strength, not recency alone — the Universe shows the top few.
  return people.sort((a, b) => (b.strength ?? 0) - (a.strength ?? 0)).slice(0, limit);
}

/** Retrieval-first People: match name / company / email / domain across every sender we have seen. */
export function searchPeople(index: IndexedMessage[], query: string, waitingOnEmails: Set<string> = new Set(), prefs?: PreferenceStore): Person[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  const myThreads = new Set(index.filter((m) => m.sentByMe).map((m) => m.threadId));
  const byEmail = new Map<string, IndexedMessage[]>();
  for (const m of index) {
    if (m.sentByMe) continue;
    const domain = m.fromEmail.split("@")[1] ?? "";
    if (m.fromEmail.toLowerCase().includes(q) || m.fromName.toLowerCase().includes(q) || domain.includes(q)) byEmail.set(m.fromEmail, [...(byEmail.get(m.fromEmail) ?? []), m]);
  }
  // Rank by relationship relevance: name/company/email match quality + strength (prototype scoring), never alphabetically.
  const scored = [...byEmail.entries()].map(([email, msgs]) => {
    const p = personFrom(email, msgs.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)), waitingOnEmails, myThreads, prefs);
    const name = p.name.toLowerCase(), company = (p.company ?? "").toLowerCase();
    let score = 0;
    if (name.startsWith(q)) score += 80;
    if (name.includes(q)) score += 55;
    if (company.includes(q)) score += 35;
    if (email.includes(q)) score += 30;
    score += (p.strength ?? 0) / 10;
    return { p, score };
  });
  return scored.sort((a, b) => b.score - a.score).slice(0, 8).map((x) => x.p);
}

const STOP = new Set("re fwd fw the and for your you with from this that have will been about what when where which their there here just into over under only more most some such than then them they those very yours order invoice receipt update please subject regarding hello thanks thank quick reminder message email".split(" "));
/** Top recurring subject words — cheap "topics" without any external lookup. Name/email tokens of the sender and the user are excluded. The user's tokens come from XAVIOUR_OWN_NAME_TOKENS (space-separated, optional) so no name lives in source. */
function topicsOf(msgs: IndexedMessage[]): string[] {
  const freq = new Map<string, number>();
  const own = new Set(`${msgs[0]?.fromName ?? ""} ${msgs[0]?.fromEmail ?? ""} ${process.env.XAVIOUR_OWN_NAME_TOKENS ?? ""}`.toLowerCase().replace(/[^a-z0-9\s@.]/g, " ").split(/[\s@.]+/));
  for (const m of msgs) for (const w of m.subject.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/)) if (w.length >= 5 && !STOP.has(w) && !own.has(w) && !/^\d+$/.test(w)) freq.set(w, (freq.get(w) ?? 0) + 1);
  return [...freq.entries()].filter(([, n]) => n >= 2 || msgs.length <= 2).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w]) => w);
}
/** Company from the domain (no enrichment): "harrowby.example" → "Harrowby"; freemail → none. */
export function companyOf(email: string, name: string): string | undefined {
  const domain = (email.split("@")[1] ?? "").toLowerCase();
  if (/^(gmail|googlemail|yahoo|hotmail|outlook|live|icloud|me|proton(mail)?|gmx)\./.test(domain)) return undefined;
  // Take the registrable label: last label before the TLD, skipping public SLDs (co.uk, com.mx …) — subdomains never leak as "companies".
  const labels = domain.split(".").filter(Boolean);
  const SLD = new Set(["co", "com", "org", "net", "ac", "gov", "edu"]);
  const core = labels.length >= 3 && SLD.has(labels[labels.length - 2] ?? "") ? labels[labels.length - 3] ?? "" : labels[Math.max(0, labels.length - 2)] ?? "";
  if (!core) return undefined;
  const pretty = core.charAt(0).toUpperCase() + core.slice(1);
  return name.toLowerCase().includes(core) ? name : pretty;
}

/** Class 1: code mails often carry the code in the Subject — never echo digit groups from them into client payloads. */
const CODE_SUBJECT_RE = /\b(code|otp|passcode|verification|2fa|one[- ]?time)\b/i;
export function safeSubject(m: Pick<IndexedMessage, "subject" | "category">): string {
  return m.category === "signal_candidate" || CODE_SUBJECT_RE.test(m.subject) ? m.subject.replace(/\d[\d\s-]{3,}\d/g, "•••") : m.subject;
}

/** myThreads is optional: when provided, replied-thread counts feed strength/favourite. */
export function personFrom(email: string, msgs: IndexedMessage[], waitingOnEmails: Set<string>, myThreads: Set<string> = new Set(), prefs?: PreferenceStore): Person {
  const latest = msgs[0]!;
  const days = (Date.now() - Date.parse(latest.receivedAt)) / 864e5;
  const health = days < 7 ? "healthy" : days < 30 ? "cooling" : "overdue";
  const span = Math.max(1, Math.round((Date.parse(msgs[0]!.receivedAt) - Date.parse(msgs[msgs.length - 1]!.receivedAt)) / 864e5));
  const replied = new Set(msgs.filter((m) => myThreads.has(m.threadId)).map((m) => m.threadId)).size;
  const shelves: NonNullable<Person["shelves"]> = [];
  if (days < 7) shelves.push("recent");
  if (msgs.length >= 10) shelves.push("frequent");
  if (waitingOnEmails.has(email)) shelves.push("waiting_on");
  // Needs attention = a real two-way relationship that has gone quiet (not every old sender).
  if ((replied >= 2 || (replied >= 1 && msgs.length >= 10)) && days >= 45) shelves.push("needs_attention");
  // Relationship strength: volume (log), replies (strong), recency; institutions/services cap lower.
  const isPerson = latest.category === "human" || replied > 0;
  const kind: NonNullable<Person["kind"]> = isPerson ? "person" : /bank|insur|revenue|gov|clinic|health/i.test(email) ? "institution" : latest.isFromNoReply ? "service" : "organisation";
  // 0–100, discriminative: volume (log), replies (strongest evidence of a relationship), recency; non-people capped lower.
  const strength = Math.round(Math.min(100, 12 * Math.log2(msgs.length + 1) + 9 * Math.min(replied, 5) + (days < 7 ? 12 : days < 30 ? 6 : 0) - (kind === "person" ? 0 : 20)));
  const openState: NonNullable<Person["openState"]> = waitingOnEmails.has(email) ? "waiting" : shelves.includes("needs_attention") ? "attention" : "none";
  const t = tr().snapshot;
  return {
    personId: `p-${email}`,
    name: latest.fromName || email,
    role: latest.category === "human" ? t.roles.contact : t.roles.sender,
    initials: initials(latest.fromName || email),
    trustLabel: prefs?.neverAuto(email)
      ? t.people.ruleNever
      : prefs?.space(email) === "today" ? t.people.ruleToday
      : prefs?.space(email) === "quiet" ? t.people.ruleQuiet
      : msgs.length >= 10 ? t.people.frequent : t.people.learning,
    narrative: t.people.narrative(msgs.length, span, safeSubject(latest), ago(latest.receivedAt)),
    cadence: { health: health as Person["cadence"]["health"], description: days < 7 ? t.people.activeWeek : t.people.lastHeard(ago(latest.receivedAt)) },
    facts: [{
      factId: `f-${latest.id}`, kind: "context" as const, label: t.people.latestThread, value: safeSubject(latest),
      provenance: { learnedFromMessages: msgs.length, lastConfirmedAt: latest.receivedAt, sourceRef: { providerMessageId: latest.id, providerConversationId: latest.threadId, sender: latest.fromEmail, receivedAt: latest.receivedAt } },
    }],
    email, domain: email.split("@")[1] ?? "", messageCount: msgs.length, lastSeenAt: latest.receivedAt, shelves,
    strength: Math.max(5, strength), repliedThreads: replied, company: companyOf(email, latest.fromName), topics: topicsOf(msgs), openState,
    favourite: replied >= 3 || (msgs.length >= 15 && kind === "person"), kind,
  };
}

/** Glass box: what the rule engine categorized this sync (proposals only). */
export function buildActivity(items: Classified[]): ActivityEvent[] {
  const t = tr().snapshot.activity;
  const groups: { kind: "filed" | "muted" | "tracked" | "protected"; cats: string[] }[] = [
    { kind: "filed", cats: ["newsletter"] },
    { kind: "muted", cats: ["promo"] },
    { kind: "tracked", cats: ["notification"] },
    { kind: "protected", cats: ["signal_otp", "signal_flight", "signal_reservation", "signal_renewal"] },
  ];
  const out: ActivityEvent[] = [];
  for (const g of groups) {
    const matched = items.filter(({ cls }) => g.cats.includes(cls.category));
    if (matched.length === 0) continue;
    out.push({
      activityId: `a-${g.kind}`,
      kind: g.kind,
      action: t[g.kind].action,
      reasoning: t[g.kind].reasoning,
      occurredAt: new Date().toISOString(),
      itemCount: matched.length,
      undoable: true,
      undone: false,
      agent: t.agent,
      sourceRefs: matched.slice(0, 5).map(({ msg }) => sourceRef(msg)),
    });
  }
  return out;
}

/**
 * Tidy = DRY-RUN PROPOSAL over the full backlog index. Every row states the
 * exact operation it WOULD perform and why. Nothing executes: the app holds
 * read-only scopes, and gmail.modify requires the user's explicit approval.
 * Only reversible operations are ever proposed (archive / label — no deletes).
 */
/**
 * Signals; OTP codes extracted upstream live in the store vault, never here.
 * Dedup rules: one signal per thread; one booking per sender+subject (newest
 * wins); OTP/security codes older than 15 minutes are expired noise and drop.
 */
/**
 * Best-effort event time from subject/body ("Sat 16 Aug", "16/08/2026", "2026-08-16 19:30",
 * "August 16"). Returns the latest plausible future-ish date found, or null.
 */
export function guessEventTime(text: string, receivedAt: string): number | null {
  const y = new Date(receivedAt).getFullYear();
  const months = "jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec";
  const found: number[] = [];
  const push = (d: Date) => { if (!Number.isNaN(d.getTime())) found.push(d.getTime()); };
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/g)) push(new Date(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 23), +(m[5] ?? 59)));
  for (const m of text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)) push(new Date(+m[3]!, +m[2]! - 1, +m[1]!, 23, 59));
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${months})[a-z]*\\.?(?:\\s+(\\d{4}))?`, "gi"))) push(new Date(m[3] ? +m[3] : y, "jan feb mar apr may jun jul aug sep oct nov dec".split(" ").indexOf(m[2]!.slice(0, 3).toLowerCase()), +m[1]!, 23, 59));
  for (const m of text.matchAll(new RegExp(`\\b(${months})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?`, "gi"))) push(new Date(m[3] ? +m[3] : y, "jan feb mar apr may jun jul aug sep oct nov dec".split(" ").indexOf(m[1]!.slice(0, 3).toLowerCase()), +m[2]!, 23, 59));
  // Prefer dates at/after receipt (an event is booked for later, not earlier).
  const recv = Date.parse(receivedAt) - 864e5;
  const future = found.filter((t) => t >= recv);
  if (future.length === 0) return null;
  return Math.min(...future);
}

/**
 * Whole calendar days from the user's today (app timezone — the container runs in UTC) to the stated
 * date. guessEventTime builds dates in server-local time, so t's local Y/M/D is the email's own date.
 */
function calendarDaysUntil(t: number, now: number): number {
  const stated = new Date(t), today = zonedDate(now);
  return Math.round((Date.UTC(stated.getFullYear(), stated.getMonth(), stated.getDate()) - Date.UTC(today.y, today.m - 1, today.d)) / 864e5);
}

/**
 * Live Now emission windows (2026-09-07). These are NOT expiries and are never sent to a client as
 * one: they are how long the SERVER keeps emitting a signal that states no time of its own. An item
 * whose expiry basis is "none" leaves the rail when this window passes, on the next sync.
 */
const EMIT_WINDOW_MS = { delivery: 3 * 864e5 } as const;

/** No authoritative time exists — say so rather than inventing one. */
const NO_EXPIRY = { at: null, basis: "none" } as const;
/** A time the source itself stated (departure, due date, calendar end). */
const stated = (t: number) => ({ at: new Date(t).toISOString(), basis: "stated" as const });

/**
 * The product's documented TTL for a short-lived authentication code. Module scope since 2026-09-07
 * so it is ONE policy: the OTP drop threshold, the OTP stamped expiry, and the expiry of any other
 * kind that happens to carry a code all read this single value.
 */
const OTP_TTL_MS = 15 * 60e3;

/**
 * Expiry for a signal that carries a protected code (2026-09-07 hardening). Every code-bearing
 * signal gets this regardless of kind, because `revealSignalValue` fails closed on `expiry` — before
 * this, a code inside a security alert inherited basis "none" and so stayed revealable for the whole
 * two-day emission window instead of expiring with the code it protects.
 */
const codeExpiry = (receivedAt: string) => ({
  at: new Date(Date.parse(receivedAt) + OTP_TTL_MS).toISOString(),
  basis: "policy" as const,
});

/**
 * Where the details live. An attachment-only ticket (PDF, "cannot be rendered in a text viewer") has no
 * usable body, so the note names the attached file instead of pretending the mail said more.
 */
function sourceNote(msg: NormalizedMessage): string {
  const names = msg.attachmentNames ?? [];
  const bodyUnusable = msg.bodyText.trim().length < 120 || /cannot be (rendered|displayed)|view(ed)? in (a|your) (text|email) (viewer|client)/i.test(msg.bodyText);
  if (names.length > 0 && bodyUnusable) return tr().snapshot.signals.ticketAttached(names[0]!);
  return tr().snapshot.signals.fromInbox;
}

/** Digit runs never travel in a summary for code-bearing mail; other kinds keep their subject. */
const displaySafe = (subject: string, codeBearing: boolean) => (codeBearing ? subject.replace(/\d[\d\s-]{3,}\d/g, "•••") : subject);

export function buildSignals(items: Classified[]): Signal[] {
  // Live Now = currently useful. A parsed event date decides on its own: future keeps the
  // booking live however old the confirmation mail is, past drops it outright. Only an
  // UNDATED booking falls back to an age limit (3 days, flights a week).
  const NO_DATE_TTL_MS = { reservation: 3 * 864e5, flight: 7 * 864e5 } as const;
  const stillUseful = (kind: "reservation" | "flight", msg: NormalizedMessage): boolean => {
    const t = guessEventTime(`${msg.subject}\n${msg.bodyText.slice(0, 2000)}`, msg.receivedAt);
    if (t !== null) return t >= Date.now();
    return Date.now() - Date.parse(msg.receivedAt) < NO_DATE_TTL_MS[kind];
  };
  const seenThreads = new Set<string>();
  const seenBookings = new Set<string>();
  const out: Signal[] = [];
  const sl = tr().snapshot.signals;
  // items arrive newest-first, so "first seen" = "newest" for every dedup key.
  for (const { msg, cls } of items) {
    if (seenThreads.has(msg.threadId)) continue;
    // The newest source state supersedes older alerts even when it is resolved/non-signal.
    seenThreads.add(msg.threadId);
    if (cls.category === "signal_otp" && Date.now() - Date.parse(msg.receivedAt) > OTP_TTL_MS) {
      continue;
    }
    // Renewal / charge / deadline: live until the stated date, else 14 days — a decision window, not a memory.
    if (cls.category === "signal_renewal") {
      const t = guessEventTime(`${msg.subject}\n${msg.bodyText.slice(0, 2000)}`, msg.receivedAt);
      const past = t !== null ? t < Date.now() : Date.now() - Date.parse(msg.receivedAt) > 14 * 864e5;
      if (past) continue;
    }
    if (cls.category === "signal_flight" && !stillUseful("flight", msg)) continue;
    if (cls.category === "signal_reservation" && !stillUseful("reservation", msg)) continue;
    if (cls.category === "signal_flight" || cls.category === "signal_reservation") {
      const key = `${msg.from.email}|${msg.subject.toLowerCase().replace(/\b(re|fwd?):\s*/g, "").replace(/\d+/g, "#").trim()}`;
      if (seenBookings.has(key)) continue;
      seenBookings.add(key);
    }
    // Security requires current source evidence; delivery keeps its separate emission policy.
    if (cls.category === "signal_security") {
      if (cls.extracted.codeLabel) {
        if (!(Date.parse(msg.receivedAt) + OTP_TTL_MS > Date.now())) continue;
      } else {
        // Fresh Gmail labels plus an explicit risk/action in the subject; boilerplate
        // "if this wasn't you" in a historical notice is not evidence of an active risk.
        const actionNeeded = /suspicious activity|unauthori[sz]ed|compromised|action required|secure your account/i.test(msg.subject);
        const resolved = /resolved|secured|no action (?:is )?(?:needed|required)/i.test(msg.subject);
        if (!msg.labelIds.includes("INBOX") || !msg.labelIds.includes("UNREAD") || !actionNeeded || resolved) continue;
      }
    }
    if (cls.category === "signal_delivery") {
      const t = guessEventTime(`${msg.subject}\n${msg.bodyText.slice(0, 2000)}`, msg.receivedAt);
      const past = t !== null ? t < Date.now() : Date.now() - Date.parse(msg.receivedAt) > EMIT_WINDOW_MS.delivery;
      if (past) continue;
    }
    // A code was extracted upstream into the per-user vault (never here): the signal only says one exists.
    const codeLabel = cls.extracted.codeLabel;
    const base = {
      signalId: `s-${msg.id}`,
      title: msg.from.name,
      meta: ago(msg.receivedAt),
      alert: "new" as const,
      sourceRef: sourceRef(msg),
      createdAt: msg.receivedAt,
      summary: displaySafe(msg.subject, cls.category === "signal_otp" || cls.category === "signal_security"),
      ...(codeLabel ? { sensitive: { kind: "code" as const, label: codeLabel } } : {}),
    };
    if (cls.category === "signal_otp") {
      out.push({
        ...base,
        kind: "otp",
        typeLabel: `${sl.securityCode} · ${ago(msg.receivedAt)}`,
        icon: "🔐",
        expiresAt: new Date(Date.parse(msg.receivedAt) + OTP_TTL_MS).toISOString(),
        // "policy": a sign-in code genuinely expires, but the mail rarely states when — this is the
        // product's own documented 15-minute window, declared as such rather than passed off as stated.
        expiry: codeExpiry(msg.receivedAt),
        note: sl.otpNote,
      });
    } else if (cls.category === "signal_security") {
      const ev = (cls.extracted.securityEvent ?? "other") as "sign_in" | "password" | "device" | "permission" | "recovery" | "other";
      const what = sl.security[ev];
      out.push({
        ...base,
        kind: "security",
        typeLabel: `${what} · ${ago(msg.receivedAt)}`,
        icon: "🛡️",
        event: ev,
        service: msg.from.name,
        // Risk state has no invented source expiry. Freshness and durable resolution
        // are enforced separately by signalLifecycle; codes also have their own expiry.
        expiry: codeLabel ? codeExpiry(msg.receivedAt) : NO_EXPIRY,
        detail: displaySafe(msg.subject, true),
        note: sl.securityNote,
      });
    } else if (cls.category === "signal_renewal") {
      const phrase = cls.extracted.commercial ?? "renewal";
      const t = guessEventTime(`${msg.subject}\n${msg.bodyText.slice(0, 2000)}`, msg.receivedAt);
      // Calendar days to the stated date — not hours-until-23:59 rounded, which said "in 4 days" every morning for a date 3 days away.
      const days = t !== null ? Math.max(0, calendarDaysUntil(t, Date.now())) : null;
      // Amount, when the subject/body states one ("€219", "$9.99", "£12"): shown next to the timing, never guessed.
      const amount = `${msg.subject}\n${msg.bodyText.slice(0, 2000)}`.match(/(?:€|£|\$|EUR|USD|GBP)\s?\d{1,5}(?:[.,]\d{2})?/)?.[0]?.replace(/\s+/g, "");
      const what = sl.renewal[/price|tariff|rate|pricing|fee/i.test(phrase) ? "price"
        : /cancel/i.test(phrase) ? "cancel"
        : /trial/i.test(phrase) ? "trial"
        : /due|pay |payment/i.test(phrase) ? "payment"
        : /(book|reserve|confirm|respond|quote|estimate|hold|seat)/i.test(phrase) ? "deadline"
        : /charge|bill/i.test(phrase) ? "charge" : "renewal"];
      out.push({
        ...base,
        kind: "renewal",
        typeLabel: `${what} · ${days !== null ? (days === 0 ? sl.today : sl.inDays(days)) : ago(msg.receivedAt)}${amount ? ` · ${amount}` : ""}`,
        icon: "💳",
        merchant: msg.from.name,
        whatLabel: what,
        ...(t !== null ? { dueAt: new Date(t).toISOString() } : {}),
        expiry: t !== null ? stated(t) : NO_EXPIRY,
        detail: msg.subject,
        note: sl.renewalNote,
      });
    } else if (cls.category === "signal_flight") {
      out.push({
        ...base,
        kind: "flight",
        typeLabel: `${sl.flight} · ${ago(msg.receivedAt)}`,
        icon: "✈️",
        carrier: msg.from.name,
        flightNumber: cls.extracted.flightNumber ?? "—",
        route: cls.extracted.route ?? msg.subject.slice(0, 40),
        // Real departure when the mail states one; otherwise the mail's own date (a past time = "unknown" to the Live Now model).
        departsAt: (() => { const t = guessEventTime(`${msg.subject}\n${msg.bodyText.slice(0, 2000)}`, msg.receivedAt); return t ? new Date(t).toISOString() : msg.receivedAt; })(),
        // `departsAt` keeps its legacy fallback for the existing web rail; the authoritative answer is here.
        expiry: (() => { const t = guessEventTime(`${msg.subject}\n${msg.bodyText.slice(0, 2000)}`, msg.receivedAt); return t !== null ? stated(t) : NO_EXPIRY; })(),
        detail: msg.subject,
        note: sourceNote(msg),
      });
    } else if (cls.category === "signal_reservation") {
      out.push({
        ...base,
        kind: "reservation",
        typeLabel: `${cls.extracted.transport === "ticket" ? sl.ticket : sl.reservation} · ${ago(msg.receivedAt)}`,
        icon: cls.extracted.transport === "ticket" ? "🎫" : "📅",
        venue: msg.from.name,
        expiry: (() => { const t = guessEventTime(`${msg.subject}\n${msg.bodyText.slice(0, 2000)}`, msg.receivedAt); return t !== null ? stated(t) : NO_EXPIRY; })(),
        detail: msg.subject,
        note: sourceNote(msg),
      });
    } else if (cls.category === "signal_delivery") {
      const t = guessEventTime(`${msg.subject}\n${msg.bodyText.slice(0, 2000)}`, msg.receivedAt);
      const arrived = /\b(delivered|has arrived|collected)\b/i.test(msg.subject);
      out.push({
        ...base,
        kind: "delivery",
        typeLabel: `${arrived ? sl.delivered : sl.delivery} · ${ago(msg.receivedAt)}`,
        icon: "📦",
        carrier: msg.from.name,
        // Display copy only when the mail stated a date; never a guess dressed up as a window.
        windowLabel: t !== null ? appDayLabel(t, undefined, currentLanguage()) : arrived ? sl.delivered : sl.inTransit,
        expiry: t !== null ? stated(t) : NO_EXPIRY,
        detail: msg.subject,
        note: sl.fromInbox,
      });
    }
  }
  return out.slice(0, 6);
}

/**
 * Live Now from the REAL calendar: events starting within the next 2 hours (or
 * already running) become transient `event` signals. Never inferred from mail;
 * all-day events are not "imminent" and stay in the Calendar panel only.
 */
export function buildEventSignals(events: CalendarEvent[], now = Date.now()): Signal[] {
  const SOON_MS = 2 * 36e5;
  const ev = tr().snapshot.events;
  return events
    .filter((e) => !e.allDay && e.start && e.end)
    .filter((e) => Date.parse(e.start) - now <= SOON_MS && Date.parse(e.end) > now)
    .slice(0, 3)
    .map((e) => {
      const startsIn = Math.round((Date.parse(e.start) - now) / 60e3);
      const t = appTimeLabel(e.start);
      return {
        signalId: `s-cal-${e.id}`,
        kind: "event" as const,
        title: e.title,
        typeLabel: startsIn <= 0 ? ev.now : ev.inMin(startsIn),
        meta: `${t}${e.location ? ` · ${e.location}` : ""}${e.attendeeCount > 1 ? ` · ${ev.attendees(e.attendeeCount)}` : ""}`,
        alert: startsIn <= 60 ? ("new" as const) : ("none" as const),
        icon: "🗓️",
        startsAt: new Date(e.start).toISOString(),
        endsAt: new Date(e.end).toISOString(),
        createdAt: new Date(e.start).toISOString(),
        summary: e.title,
        // The calendar states both ends: the most authoritative expiry the product has.
        expiry: { at: new Date(e.end).toISOString(), basis: "stated" as const },
        location: e.location,
        detail: e.description || ev.fromCalendar,
        note: ev.note,
        sourceRef: { providerMessageId: e.id, providerConversationId: e.id, sender: "calendar", receivedAt: new Date(e.start).toISOString() },
      };
    });
}

export function buildSummary(progress: IndexProgress, quietCount: number, workingSetSize: number): TodaySummary {
  const indexed = progress.indexedCount.toLocaleString(currentDateLocale()), t = tr().snapshot.summary;
  return {
    dayLabel: appDayLabel(undefined, undefined, currentLanguage()),
    // The hero number is the DECISION working set, not the archive inventory.
    messagesUnderstood: workingSetSize,
    handledQuietly: quietCount,
    // Detailed telemetry stays here (popover); the header chip shows only health.
    agentStatus: (progress.complete ? t.agentDone : t.agentIndexing)(workingSetSize, indexed),
    health: progress.complete ? "up_to_date" : "indexing",
    healthLabel: progress.complete ? t.upToDate : t.indexing,
    statusDetail: [t.workingSet(workingSetSize), t.archived(indexed, progress.complete), t.quiet(quietCount.toLocaleString(currentDateLocale())), t.lastSync(appTimeLabel(Date.now()))],
  };
}

/** Real Google Calendar appointments — never inferred from email. */
export function buildCalendarDay(events: CalendarEvent[]): CalendarDay {
  const c = tr().snapshot.calendar;
  const timeLabel = (e: CalendarEvent) => (e.allDay ? c.allDay : appTimeLabel(e.start));
  const n = events.length;
  return {
    dayLabel: appDayLabel(undefined, undefined, currentLanguage()),
    headline: n === 0 ? c.clear : n === 1 ? c.one : c.many(n),
    summary: n === 0 ? c.nothing : c.straight,
    items: events.map((e) => ({
      itemId: `c-${e.id}`,
      kind: "meeting" as const,
      timeLabel: timeLabel(e),
      title: e.title,
      narrative: [e.location && c.at(e.location), e.attendeeCount > 1 && tr().snapshot.events.attendees(e.attendeeCount)].filter(Boolean).join(" · ") || c.noDetails,
      startsAt: e.start, endsAt: e.end, allDay: e.allDay,
    })),
    whyNote: c.whyNote,
  };
}
