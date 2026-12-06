/**
 * ON-DEMAND DETAIL READERS — Today Focus (thread + original), Review context and
 * Live Now Quick Glance. Split from store.ts (2026-08-18) at its natural seam:
 * these read the last sync's state via store.readState() and fetch at most ONE
 * original from Gmail when the working set no longer holds it. Nothing here is
 * persisted; nothing here writes to Gmail. OTP codes never travel through these
 * payloads — revealOtpCode stays the only path.
 */
import type { DecisionDetail, ReviewDetail, SignalDetail } from "@xaviour/core/schemas";
import { fetchMessagesById } from "../google/gmail";
import type { GoogleAccountContext } from "../google/accountContext";
import { guessEventTime } from "./buildSnapshot";
import { actionableDecisionId } from "./actionables";
import { getCachedDraft, isDraftable } from "./drafts";
import type { AuthenticatedUser } from "../identity";
import { readState } from "./store";
import { tr, currentDateLocale } from "../i18n/context";

function mustFind<T>(value: T | null | undefined, what: string): NonNullable<T> {
  if (value === null || value === undefined) throw new Error(`${what} not found`);
  return value;
}

/**
 * Today Focus (v7): Thread + Original for one decision, fetched on demand and
 * never stored. Thread = indexed messages in the conversation (newest first),
 * tagged with what we deterministically know (your message, reminder). Original
 * = the primary message: from / to / when / subject / full body (attachments
 * are not exposed by the metadata pipeline → attachmentsKnown=false). No draft
 * capability exists yet, so `draft` is never fabricated.
 */
export async function decisionDetail(ctx: GoogleAccountContext, decisionId: string, user?: AuthenticatedUser): Promise<DecisionDetail> {
  const { snapshot, index: idx, messages: lastMessages, actionables: lastActionables } = readState(user);
  const s = mustFind(snapshot, "snapshot");
  const d = mustFind(s.decisions.find((x) => x.decisionId === decisionId), "decision");
  const id = d.sourceRef.providerMessageId;
  const threadId = d.sourceRef.providerConversationId;
  const fam = decisionId.startsWith("act-") ? lastActionables.find((f) => actionableDecisionId(f.familyKey) === decisionId) : undefined;
  const contextIds = new Set(fam?.context.map((c) => c.id) ?? []);
  // Reconciliation evidence (later confirmation / my reply) joins the thread view, tagged.
  const relatedIds = new Set((d.related ?? []).map((r) => r.providerMessageId));
  const inThread = idx.filter((m) => m.threadId === threadId || contextIds.has(m.id) || relatedIds.has(m.id)).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, 10);
  const thread = inThread.map((m) => ({
    id: m.id, from: m.sentByMe ? tr().snapshot.details.you : m.fromName || m.fromEmail, subject: m.subject, receivedAt: m.receivedAt, sentByMe: m.sentByMe,
    // Tag values are stable keys the client compares against (FocusView) — not localized here.
    tag: m.id === id ? "Newest" : m.sentByMe ? "Your message" : contextIds.has(m.id) ? "Earlier reminder" : relatedIds.has(m.id) ? "Later update" : undefined,
  }));
  const msg = lastMessages.find((m) => m.id === id) ?? (await fetchMessagesById(ctx, [id], s.user.fullName))[0];
  const meta = idx.find((m) => m.id === id);
  return {
    decisionId,
    thread,
    original: {
      from: msg ? `${msg.from.name} <${msg.from.email}>` : `${d.person.name} <${d.sourceRef.sender}>`,
      to: msg?.to?.length ? msg.to.join(", ") : s.user.fullName,
      when: msg?.receivedAt ?? d.sourceRef.receivedAt,
      subject: msg?.subject ?? meta?.subject ?? d.headline,
      body: (msg?.bodyText ?? "").trim() || tr().snapshot.details.noBody,
      attachments: [], attachmentsKnown: false,
    },
    // Drafting MVP: only what is already prepared — Focus asks for a draft explicitly (on demand, cached).
    draft: getCachedDraft(decisionId, user)?.body,
    draftState: getCachedDraft(decisionId, user) ?? (isDraftable(decisionId) ? { decisionId, status: "preparing", revisions: 0, canSend: false } : undefined),
    openInGmailUrl: `https://mail.google.com/mail/u/0/#all/${threadId}`,
    replyInGmailUrl: `https://mail.google.com/mail/u/0/#all/${threadId}`,
  };
}

/**
 * Richer context for an opened Review card: bounded original excerpt (working-set body
 * or ONE Gmail read), other messages in the thread and earlier mail from the same
 * sender — all from what we already hold. Never persisted.
 */
export async function reviewDetail(ctx: GoogleAccountContext, reviewId: string, user?: AuthenticatedUser): Promise<ReviewDetail> {
  const { snapshot, index: idx, messages: lastMessages } = readState(user);
  const s = mustFind(snapshot, "snapshot");
  const item = mustFind(s.review.find((r) => r.reviewId === reviewId), "review item");
  const id = item.sourceRef.providerMessageId;
  const me = idx.find((m) => m.id === id);
  let excerpt = "";
  try {
    const msg = lastMessages.find((m) => m.id === id) ?? (await fetchMessagesById(ctx, [id], s.user.fullName))[0];
    // Plain words only: drop URLs/tracking links so the excerpt reads like the message, not its markup.
    excerpt = (msg?.bodyText ?? msg?.snippet ?? "").replace(/\(?https?:\/\/\S+\)?/g, "").replace(/\s+/g, " ").trim().slice(0, 400);
  } catch { excerpt = ""; }
  const threadId = item.sourceRef.providerConversationId;
  const thread = idx.filter((m) => m.threadId === threadId && m.id !== id).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, 5)
    .map((m) => ({ id: m.id, from: m.sentByMe ? tr().snapshot.details.you : m.fromName || m.fromEmail, subject: m.subject, receivedAt: m.receivedAt, sentByMe: m.sentByMe }));
  const previous = idx.filter((m) => m.fromEmail.toLowerCase() === item.sourceRef.sender.toLowerCase() && m.threadId !== threadId).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, 3)
    .map((m) => ({ id: m.id, subject: m.subject, receivedAt: m.receivedAt }));
  return {
    reviewId, title: item.subject, summary: item.why ?? item.evidence, excerpt,
    thread, previous,
    openOriginalUrl: `https://mail.google.com/mail/u/0/#all/${threadId}`,
    replyUrl: `https://mail.google.com/mail/u/0/#all/${threadId}`,
  };
}

/**
 * Quick Glance: the useful original details for a Live Now item, fetched on
 * demand (working-set body if we still hold it, otherwise ONE Gmail read) and
 * never persisted. OTP codes are NOT included — revealOtpCode stays the only path.
 */
export async function signalDetail(ctx: GoogleAccountContext, signalId: string, user?: AuthenticatedUser): Promise<SignalDetail> {
  const { snapshot, messages: lastMessages } = readState(user);
  const s = mustFind(snapshot, "snapshot");
  const sig = mustFind(s.signals.find((x) => x.signalId === signalId), "signal");
  const t = tr().snapshot.details, fmt = currentDateLocale();
  // Calendar events are not mail: answer from the event itself (already fetched, read-only).
  if (sig.kind === "event") {
    const when = new Date(sig.startsAt).toLocaleString(fmt, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    return {
      signalId, title: sig.title, subject: sig.title, from: "Google Calendar", receivedAt: sig.startsAt,
      facts: [{ label: t.when, value: when }, ...(sig.location ? [{ label: t.where, value: sig.location }] : [])],
      links: [], excerpt: sig.detail, openOriginalUrl: "https://calendar.google.com/calendar/u/0/r/day",
    };
  }
  // Class 1: a protected value never travels through Quick Glance — not as subject, fact, link or
  // excerpt. Keyed on `sensitive` (2026-09-07), so a security alert that carries a code is guarded
  // exactly like an OTP, while a code-free security alert keeps its useful detail below.
  if (sig.sensitive) {
    return {
      signalId, title: sig.title, subject: sig.title, from: sig.title, receivedAt: sig.sourceRef.receivedAt,
      facts: [
        { label: sig.sensitive.label, value: t.reveal },
        ...(sig.expiry.at ? [{ label: t.expires, value: new Date(sig.expiry.at).toLocaleTimeString(fmt, { hour: "2-digit", minute: "2-digit" }) }] : []),
      ],
      links: [], excerpt: "", openOriginalUrl: `https://mail.google.com/mail/u/0/#all/${sig.sourceRef.providerConversationId}`,
    };
  }
  const id = sig.sourceRef.providerMessageId;
  const msg = lastMessages.find((m) => m.id === id) ?? (await fetchMessagesById(ctx, [id], s.user.fullName))[0];
  if (!msg) throw new Error("original message not available");
  const text = `${msg.subject}\n${msg.bodyText}`;
  const facts: SignalDetail["facts"] = [];
  const when = guessEventTime(text, msg.receivedAt);
  if (when) facts.push({ label: t.when, value: new Date(when).toLocaleString(fmt, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) });
  const time = text.match(/\b(\d{1,2}[:.]\d{2}\s?(?:am|pm)?|\d{1,2}\s?(?:am|pm))\b/i)?.[1];
  if (time && !when) facts.push({ label: t.time, value: time });
  const loc = text.match(/(?:location|venue|address|where|at)\s*[:\-–]\s*([^\n]{4,80})/i)?.[1]?.trim();
  if (loc) facts.push({ label: t.where, value: loc });
  const ref = text.match(/(?:booking|confirmation|reservation|reference|order|ticket|pnr|record locator)\s*(?:number|no\.?|#|ref\.?|code)?\s*[:\-–]?\s*([A-Z0-9][A-Z0-9-]{4,})/i)?.[1];
  if (ref) facts.push({ label: t.reference, value: ref });
  if (sig.kind === "flight") { facts.push({ label: t.flight, value: `${sig.carrier} ${sig.flightNumber}` }); if (sig.route) facts.push({ label: t.route, value: sig.route }); }
  // Links: dedupe, skip trackers, and skip tokens the URL parser rejects (a bad token must not fail the whole glance).
  const seen = new Set<string>();
  const links: SignalDetail["links"] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s)>"']+/g)) {
    const url = m[0];
    if (seen.has(url) || /unsubscribe|track(ing)?\/click|list-manage/i.test(url)) continue;
    seen.add(url);
    try { links.push({ label: new URL(url).hostname.replace(/^www\./, ""), url }); } catch { /* unparsable token */ }
    if (links.length >= 3) break;
  }
  const excerpt = msg.bodyText.replace(/\s+/g, " ").trim().slice(0, 320);
  return {
    signalId, title: sig.title, subject: msg.subject, from: `${msg.from.name} <${msg.from.email}>`, receivedAt: msg.receivedAt,
    facts, links, excerpt, openOriginalUrl: `https://mail.google.com/mail/u/0/#all/${msg.threadId}`,
  };
}

