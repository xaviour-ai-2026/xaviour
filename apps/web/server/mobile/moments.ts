/**
 * The mobile Moment contract.
 *
 * ONE job: reconcile real Gmail + real Calendar into the small, typed shape the
 * iOS narrative surface renders — Moment / Evidence / Action / Status. The
 * phone never sees a Gmail message id, a thread id, a header or a scope. It
 * sees a sentence, the evidence behind it, and an opaque action id.
 *
 * What this file deliberately does NOT do:
 *  - it does not re-implement mail reasoning: reply detection is
 *    `replyDisposition` (the same function the web client uses);
 *  - it does not talk to Gmail directly for mutations: the CREATE_DRAFT is
 *    created through `propose()`, so the Phase 3 engine owns policy,
 *    idempotency, recipient validation and audit exactly as it does for web;
 *  - it contains no AI. The draft is a deterministic template the user edits.
 *    Reasoning arrives with voice; this milestone proves the pipe is real.
 *
 * The action id iOS receives IS the engine's proposal id, so approving from the
 * phone runs the existing confirm → execute path with nothing bolted on.
 */
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountContext } from "../google/accountContext";
import { fetchProfile, fetchRecentMessages } from "../google/gmail";
import { fetchTodayEvents, type CalendarEvent } from "../google/calendar";
import { replyDisposition } from "../pipeline/replyDisposition";
import { typeFor } from "../pipeline/senderProfiles";
import { classifySector } from "../pipeline/semantics";
import { propose } from "../actions/engine";
import { randomUUID } from "node:crypto";
import type { NormalizedMessage } from "../types";
import { currentDateLocale, currentLanguage, tr } from "../i18n/context";
import { conversationLanguage } from "../i18n/directive";
import { dict } from "../../lib/i18n";

// ── Wire contract ────────────────────────────────────────────────────────────
// These interfaces are the platform-neutral contract. They mirror the Swift
// Codable types 1:1; nothing Gmail-shaped crosses this boundary.

export type NarrativeKind = "text" | "emphasis" | "dim" | "punctuation" | "action";
export interface NarrativeSegmentDTO { kind: NarrativeKind; value: string }

export type EvidenceStateKind = "read" | "prepared" | "needsYou";
export interface EvidenceStateDTO { kind: EvidenceStateKind; label: string }

export interface EvidenceDTO {
  id: string;
  capabilityID: string | null;
  title: string;
  detail: string;
  state: EvidenceStateDTO;
}

export interface PresenceStateDTO { state: string; detail: string }

export interface ActionDTO {
  id: string;
  /** The engine proposal id. Null for a purely local choice (waiting). */
  serverActionID: string | null;
  label: string;
  type: string;
  impact: "none" | "privateChange" | "prepared" | "external";
  reversible: boolean;
  requiresApproval: boolean;
  outcomeNarrative: NarrativeSegmentDTO[];
  confirmation: string;
  outcomePresence: PresenceStateDTO;
  state: string;
  /**
   * Phase 2B (additive): what the user is confirming, verbatim — the draft
   * body the proposal recorded, and who it is addressed to (display only).
   * Present only on actions that prepared something.
   */
  preparedDraft?: string | null;
  recipient?: string | null;
}

export interface MomentDTO {
  id: string;
  title: string;
  summary: string;
  horizon: string;
  urgency: "needsYou" | "decisionReady" | "permission" | "watching";
  narrative: NarrativeSegmentDTO[];
  evidence: EvidenceDTO[];
  proposedActions: ActionDTO[];
  sourceCapabilityIDs: string[];
  symbol: string;
  trace: { tag: string; title: string; explanation: string };
}

/** Connection health, so the phone can show a real reconnect state. */
export interface StatusDTO {
  connection: "connected" | "attentionRequired" | "disconnected";
  accountLabel: string | null;
  reason: string | null;
}

export interface MomentsResponse {
  status: StatusDTO;
  moments: MomentDTO[];
}

// ── Composition ──────────────────────────────────────────────────────────────

const text = (value: string): NarrativeSegmentDTO => ({ kind: "text", value });
const em = (value: string): NarrativeSegmentDTO => ({ kind: "emphasis", value });
const punct = (value: string): NarrativeSegmentDTO => ({ kind: "punctuation", value });
const actionRef = (id: string): NarrativeSegmentDTO => ({ kind: "action", value: id });

/** A person's first name, for a sentence that reads like a person wrote it. */
function firstName(m: NormalizedMessage): string {
  const name = m.from.name?.trim();
  if (name) return name.split(/\s+/)[0] ?? name;
  return m.from.email.split("@")[0] ?? m.from.email;
}

/** English keeps its original en-GB formatting; other languages use the request's date locale. */
const dateFmt = (): string => (currentLanguage() === "en" ? "en-GB" : currentDateLocale());

function slotOf(event: CalendarEvent): { time: string; allDay: boolean } {
  if (event.allDay) return { time: tr().moments.allDay, allDay: true };
  const d = new Date(event.start);
  const time = Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleTimeString(dateFmt(), { hour: "2-digit", minute: "2-digit" });
  return { time, allDay: false };
}

/** Whole days between now and a message, for "asked you on Tuesday". */
function whenPhrase(iso: string, now: number): string {
  const w = tr().moments.when;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return w.recently;
  const days = Math.floor((now - t) / 864e5);
  if (days <= 0) return w.today;
  if (days === 1) return w.yesterday;
  if (days < 7) return w.daysAgo(days);
  return w.onDate(new Date(iso).toLocaleDateString(dateFmt(), { day: "numeric", month: "long" }));
}

/**
 * Role mailboxes: an address a TEAM reads, not a person waiting on you.
 *
 * `typeFor` only returns "person" for freemail senders or ones you have
 * replied to before, so a real colleague at a company domain you have not
 * answered yet lands in "unknown" — together with `info@`, `support@` and
 * every other generic inbox. This is the line between those two: a name, or a
 * job. Deliberately a short, readable list rather than clever inference; a
 * wrong call here shows an odd Moment, never sends anything.
 */
const ROLE_MAILBOX =
  /^(no-?reply|noreply|donotreply|do-not-reply|info|hello|hi|contact|support|help|helpdesk|admin|office|team|sales|marketing|newsletter|news|updates?|notifications?|alerts?|mailer|automated|bounce|system|invoice|receipts?|billing|statements?|accounts?|payments?|orders?|bookings?|reservations?|enquiries|enquiry|inquiries|careers|jobs|recruitment|placement|volunteer|developer|developers|security|privacy|legal|press|media|events?|community|feedback|survey|service|customerservice|care|welcome|onboarding|verify|verification|confirm|auth|login|security-noreply)(\+.*)?$/i;

/** A local part that reads like a person: no digits, no plus-addressing. */
function looksLikeAPerson(email: string): boolean {
  const local = email.split("@")[0]?.toLowerCase() ?? "";
  if (!local || local.length < 2) return false;
  if (local.includes("+")) return false;          // plus-addressing is machine routing
  if (/\d{3,}/.test(local)) return false;         // acct ids, ticket numbers
  return !ROLE_MAILBOX.test(local);
}

/**
 * Per-sender aggregates over the messages we already hold. Counting only —
 * the JUDGMENT of what a sender IS stays in `typeFor` (senderProfiles.ts), so
 * this file never grows a second set of sender heuristics.
 */
interface SenderStats {
  received: number;
  bulk: number;
  noReply: number;
  repliedThreads: number;
  humanName: boolean;
}

function senderStats(messages: NormalizedMessage[]): Map<string, SenderStats> {
  const myThreads = new Set(messages.filter((m) => m.isSentByMe).map((m) => m.threadId));
  const stats = new Map<string, SenderStats>();
  for (const m of messages) {
    if (m.isSentByMe) continue;
    const key = m.from.email.toLowerCase();
    const acc = stats.get(key) ?? { received: 0, bulk: 0, noReply: 0, repliedThreads: 0, humanName: false };
    acc.received += 1;
    if (m.hasListUnsubscribe || m.labelIds.includes("CATEGORY_PROMOTIONS")) acc.bulk += 1;
    if (m.isFromNoReply) acc.noReply += 1;
    if (myThreads.has(m.threadId)) acc.repliedThreads += 1;
    // Two words that are not a role mailbox — the same test senderProfiles uses.
    if (/^\S+\s+\S+/.test(m.from.name ?? "") &&
        !/team|support|hello|info|news|noreply|no-reply/i.test(m.from.name ?? "")) {
      acc.humanName = true;
    }
    stats.set(key, acc);
  }
  return stats;
}

/**
 * The thread most worth a human's attention: the newest inbound message from a
 * REAL PERSON whose thread `replyDisposition` says still needs a reply.
 *
 * The sender gate matters as much as the disposition. Without it the scan
 * happily picks a licence-agreement announcement — technically unanswered,
 * obviously not waiting on you — and offers to draft a reply to it. Sender
 * classification is `typeFor`, the same function the web pipeline uses.
 */
export function pickThreadNeedingReply(
  messages: NormalizedMessage[],
  now: number,
  focusMessageId?: string,
): { latest: NormalizedMessage; thread: NormalizedMessage[] } | null {
  const byThread = new Map<string, NormalizedMessage[]>();
  for (const m of messages) {
    const list = byThread.get(m.threadId) ?? [];
    list.push(m);
    byThread.set(m.threadId, list);
  }
  const stats = senderStats(messages);

  const focusThread = focusMessageId ? messages.find((m) => m.id === focusMessageId)?.threadId : undefined;
  const candidates = messages
    .filter((m) => !m.isSentByMe && !m.isFromNoReply && !m.hasListUnsubscribe)
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
    // Focused thread first (stable otherwise): the same eligibility rules still apply to it.
    .sort((a, b) => Number(b.threadId === focusThread) - Number(a.threadId === focusThread));

  for (const latest of candidates) {
    const key = latest.from.email.toLowerCase();
    const acc = stats.get(key);
    if (!acc) continue;

    const sector = classifySector(key, latest.from.name ?? "", latest.subject);
    const kind = typeFor(
      key,
      sector.sector,
      sector.protected,
      acc.received,
      acc.bulk / acc.received,
      acc.noReply / acc.received,
      acc.repliedThreads,
      acc.humanName,
    );
    // Only a person can be waiting on a reply. Bulk, service and institutional
    // senders are announcements, not conversations. "unknown" is the ambiguous
    // middle — a real colleague at a company domain lives there, so it is
    // admitted only when the address itself reads like a name.
    if (kind === "bulk" || kind === "service" || kind === "institution") continue;
    if (kind !== "person" && !looksLikeAPerson(latest.from.email)) continue;

    const thread = byThread.get(latest.threadId) ?? [latest];
    const tip = [...thread].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))[0];
    if (!tip || tip.id !== latest.id) continue;
    const repliedAfter = thread.some((m) => m.isSentByMe && m.receivedAt > latest.receivedAt);

    const result = replyDisposition({
      latest,
      thread,
      // The reply-rate signal the function was designed to take, which we were
      // previously not supplying at all.
      history: { inbound: acc.received, answered: acc.repliedThreads },
      repliedAfter,
      now,
    });
    if (result.disposition === "reply_needed") return { latest, thread };
  }
  return null;
}

/**
 * The draft Xaviour prepares. Deliberately a short, plain acknowledgement with
 * a concrete commitment — not a generated reply pretending to be the user's
 * words. The user reviews and edits it in Gmail; nothing is ever sent.
 */
function draftBody(latest: NormalizedMessage, thread: NormalizedMessage[], tomorrow: CalendarEvent[]): string {
  const busy = tomorrow.length > 0;
  // A reply follows the conversation's language (latest meaningful message), not the UI's; UI language only as fallback.
  const newestFirst = [...thread].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).map((m) => ({ body: m.bodyText }));
  const d = dict(conversationLanguage(newestFirst) ?? currentLanguage()).moments.draft;
  return [
    d.greeting(firstName(latest)),
    "",
    d.thanks,
    busy ? d.busy : d.free,
    "",
    d.signOff,
  ].join("\n");
}

export interface BuildOptions {
  /**
   * Whether to create the CREATE_DRAFT proposal. False when the caller only
   * needs the situation described (a spoken "leave it with me"), so a run that
   * will never draft does not leave an unused proposal behind.
   */
  prepareDraft?: boolean;
  /**
   * A message id the user currently has in focus (voice context). If that thread is
   * among this account's recent mail AND still needs a reply, it is picked first.
   * Unknown ids are ignored — the caller cannot reach anything it could not already see.
   */
  focusMessageId?: string;
}

/** The one Moment this milestone proves end to end. */
export async function buildTomorrowMoment(
  user: AuthenticatedUser,
  ctx: GoogleAccountContext,
  now = Date.now(),
  options: BuildOptions = {},
): Promise<MomentDTO | null> {
  const prepareDraft = options.prepareDraft ?? true;
  const profile = await fetchProfile(ctx);
  const selfEmail = profile.emailAddress;

  // Both services in parallel — this is the "evidence across apps" claim.
  const [messages, tomorrow] = await Promise.all([
    fetchRecentMessages(ctx, selfEmail),
    fetchTodayEvents(ctx, 1),
  ]);

  const picked = pickThreadNeedingReply(messages, now, options.focusMessageId);
  if (!picked) return null;
  const { latest, thread } = picked;

  // Ask the engine to prepare the draft. It re-derives authority, validates
  // recipients against thread participants, and returns a durable proposal id.
  const preparedBody = draftBody(latest, thread, tomorrow);
  const proposal = !prepareDraft ? null : await propose(user, ctx.account.id, {
    action: {
      type: "CREATE_DRAFT",
      params: {
        threadId: latest.threadId,
        inReplyToMessageId: latest.id,
        to: [latest.from.email],
        cc: [],
        subject: latest.subject.startsWith("Re:") ? latest.subject : `Re: ${latest.subject}`,
        body: preparedBody,
      },
    },
    origin: "system",
    aiUsed: false,
  });
  if (proposal && !proposal.ok) return null;

  const who = firstName(latest);
  const when = whenPhrase(latest.receivedAt, now);
  const first = tomorrow[0];
  const count = tomorrow.length;
  const slot = first ? slotOf(first) : { time: "", allDay: false };
  const t = tr().moments;

  const scheduleClause = !first
    ? t.schedule.clear
    : count === 1
      ? t.schedule.one(first.title, slot)
      : t.schedule.many(count, first.title, slot);

  // Every id on the wire is a real UUID: the client's model is UUID-typed, and
  // the engine's proposal id travels separately as `serverActionID` so a
  // client-side identifier can never be mistaken for server authority.
  const draftActionID = proposal?.ok ? proposal.proposal.id : randomUUID();
  const waitActionID = randomUUID();
  const momentID = randomUUID();
  const evidenceIDs = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];

  return {
    id: momentID,
    title: t.title(who),
    summary: t.summary(latest.subject || t.noSubject, when),
    horizon: first ? t.horizonAt(slot) : t.horizon,
    urgency: "needsYou",
    narrative: prepareDraft
      ? [
          text(scheduleClause),
          text(t.narrative.asked(who, when)),
          em(t.narrative.notReplied),
          text(t.narrative.wroteHolding),
          actionRef(draftActionID),
          text(t.narrative.or),
          actionRef(waitActionID),
          punct("."),
        ]
      : [
          text(scheduleClause),
          text(t.narrative.asked(who, when)),
          em(t.narrative.notReplied),
          actionRef(waitActionID),
        ],
    evidence: [
      {
        id: evidenceIDs[0]!,
        capabilityID: "mail",
        title: latest.subject || t.noSubject,
        detail: t.evidence.mail(latest.from.name || latest.from.email, when),
        state: { kind: "read", label: t.evidence.read },
      },
      {
        id: evidenceIDs[1]!,
        capabilityID: "mail",
        title:
          thread.length > 1
            ? t.evidence.threadCount(thread.length)
            : t.evidence.noReply,
        detail: t.evidence.outstanding,
        state: { kind: "read", label: t.evidence.read },
      },
      {
        id: evidenceIDs[2]!,
        capabilityID: "calendar",
        title: first
          ? t.evidence.events(count)
          : t.evidence.noEvents,
        detail: first ? t.evidence.calendarFrom(slot) : t.evidence.calendarPrimary,
        state: { kind: "read", label: t.evidence.read },
      },
      {
        id: evidenceIDs[3]!,
        capabilityID: null,
        title: t.evidence.prepared,
        detail: t.evidence.nothingSent,
        state: { kind: "needsYou", label: t.evidence.needsYou },
      },
    ],
    proposedActions: [
      ...(prepareDraft ? [{
        id: draftActionID,
        serverActionID: draftActionID,
        label: t.draftAction.label,
        type: "CREATE_DRAFT",
        impact: "prepared",
        reversible: true,
        requiresApproval: true,
        outcomeNarrative: [
          text(t.draftAction.done),
          em(t.draftAction.inGmail),
          text(t.draftAction.nothingSent),
        ],
        confirmation: t.draftAction.confirmation,
        outcomePresence: { state: t.draftAction.presenceState, detail: t.draftAction.presenceDetail(who) },
        state: "proposed",
        preparedDraft: preparedBody,
        recipient: latest.from.name || latest.from.email,
      } as ActionDTO] : []),
      {
        id: waitActionID,
        serverActionID: null,
        label: t.holdAction.label,
        type: "HOLD",
        impact: "none",
        reversible: true,
        requiresApproval: false,
        outcomeNarrative: [
          text(t.holdAction.held),
          text(t.holdAction.watching(who)),
          em(t.holdAction.orFills),
        ],
        confirmation: t.holdAction.confirmation,
        outcomePresence: { state: t.holdAction.presenceState, detail: t.holdAction.presenceDetail(who) },
        state: "proposed",
      },
    ],
    sourceCapabilityIDs: ["mail", "calendar"],
    symbol: "envelope",
    trace: {
      tag: t.trace.tag(thread.length + count),
      title: t.trace.title,
      explanation: t.trace.explanation,
    },
  };
}
