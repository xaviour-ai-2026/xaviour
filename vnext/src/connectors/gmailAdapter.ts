/**
 * Gmail adapter for the vNext shadow (Phase 3A): turns Gmail reads into provider-neutral events.
 * It implements the same shape the fake provider gave the slice (pull, fetchBody, threadParticipants),
 * against a GmailReadTransport. Rules that differ from the production sync on purpose:
 *  - own cursor: the caller stores it; this module never touches the app's sync_state;
 *  - an expired history anchor and a transient failure are told apart (the app returns null for both);
 *  - history is paged to completion up to a cap; beyond the cap the pull does NOT advance silently but
 *    falls back to a bounded re-list by date and says so in the outcome;
 *  - metadata carries To, Cc, In-Reply-To and Message-ID (needed for participants and reply references);
 *  - bodies are read just in time by fetchBody and never kept here.
 * Pure: no import from the application. The deterministic pre-filter is injected by the caller.
 */
import type { IncomingEvent } from "../types.ts";
import { sha256 } from "../util.ts";
import { GmailReadError, type GmailReadTransport } from "./gmailTransport.ts";

/** The header-only view the application's classifier expects (mirrors apps/web MessageMetadata; no import). */
export interface MessageMetadata {
  id: string; threadId: string; fromName: string; fromEmail: string; subject: string; receivedAt: string;
  inInbox: boolean; unread: boolean; sentByMe: boolean; hasListUnsubscribe: boolean; isFromNoReply: boolean; labelIds: string[];
}
/** What this adapter adds beyond the production shape. */
export interface MessageHeaders extends MessageMetadata { to: string[]; cc: string[]; messageIdHeader: string; inReplyTo: string }

export interface Cursor { historyId: string | null; backfillPageToken: string | null; backfillComplete: boolean }
export const EMPTY_CURSOR: Cursor = { historyId: null, backfillPageToken: null, backfillComplete: false };

export type PullOutcome = "ok" | "backfilling" | "history_expired_relisted" | "history_overflow_relisted" | "transient_failure" | "reauth_required";
export interface PullEvent { event: IncomingEvent; category: string; labelIds: string[] }
export interface PullResult {
  outcome: PullOutcome;
  events: PullEvent[];
  /** Provider deletions (messagesDeleted, or a 404 on fetch): the caller retracts links and purges derived items. */
  deletedObjectIds: string[];
  cursor: Cursor;
  stats: { historyPages: number; listPages: number; metadataReads: number; changed: number; duplicatesDropped: number };
}

export interface AdapterOptions {
  tenantId: string; userId: string; accountId: string;
  /** The connected mailbox address; decides message.sent vs message.received. */
  selfEmail: string;
  /** Deterministic pre-filter (the application's classifyMetadata, injected). */
  classify: (m: MessageMetadata) => string;
  isAutomatedSender?: (email: string) => boolean;
  /** Looks up an earlier message by its RFC Message-ID header, so In-Reply-To can become a reply reference. */
  resolveMessageIdHeader?: (header: string) => string | undefined;
  now?: () => string;
  backfillDays?: number;
  backfillPageSize?: number;
  /** Backfill pages per pull: keeps a first pull small on a large mailbox. */
  maxBackfillPagesPerPull?: number;
  /** History pages (100 records each) per pull before falling back to a bounded re-list. */
  maxHistoryPages?: number;
  /**
   * Whether an error thrown by the token supplier means the connection must be re-authorized (the application's
   * token broker throws ReconnectRequiredError on invalid_grant). Such an error is the "reauth_required" outcome,
   * never a crash: the caller then shows "reconnect" and renews nothing. Matched by name, so no application import.
   */
  isReauthError?: (err: unknown) => boolean;
}

interface GmailHeader { name: string; value: string }
interface GmailPart { mimeType?: string; filename?: string; body?: { data?: string }; parts?: GmailPart[] }
interface GmailMessage { id: string; threadId: string; labelIds?: string[]; internalDate?: string; payload?: GmailPart & { headers?: GmailHeader[] } }
type HistoryRef = { message: { id: string } };
interface HistoryPage { history?: { messagesAdded?: HistoryRef[]; messagesDeleted?: HistoryRef[]; labelsAdded?: HistoryRef[]; labelsRemoved?: HistoryRef[] }[]; historyId?: string; nextPageToken?: string }

const TOKEN_RE = /\b[A-Z]{2,5}-\d{3,6}\b/g;
const META_HEADERS = ["From", "To", "Cc", "Subject", "Date", "Message-ID", "In-Reply-To", "List-Unsubscribe"].map((h) => `metadataHeaders=${h}`).join("&");
const BODY_CAP = 4000;
const DEFAULT_AUTOMATED = /^(no-?reply|do-?not-?reply|noreply|notifications?|alerts?|mailer-daemon|postmaster|bounce)/i;

const header = (headers: GmailHeader[] | undefined, name: string) => headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
function parseAddress(raw: string): { name: string; email: string } {
  const m = raw.match(/^\s*"?([^"<]*)"?\s*<([^>]+)>/);
  const addr = m?.[2];
  if (addr) return { name: (m?.[1] ?? "").trim() || addr, email: addr.toLowerCase() };
  const email = raw.trim().toLowerCase();
  return { name: email.split("@")[0] ?? email, email };
}
const addresses = (raw: string) => raw.split(",").map((a) => parseAddress(a).email).filter(Boolean);

function decodeBody(data?: string): string { return data ? Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8") : ""; }
/** Prefer text/plain, fall back to stripped text/html. */
function extractText(part?: GmailPart): string {
  if (!part) return "";
  if (part.mimeType === "text/plain" && part.body?.data) return decodeBody(part.body.data);
  for (const p of part.parts ?? []) { const t = extractText(p); if (t) return t; }
  if (part.mimeType === "text/html" && part.body?.data) return decodeBody(part.body.data).replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
  return "";
}
function attachmentNames(part?: GmailPart, out: string[] = []): string[] {
  if (!part || out.length >= 5) return out;
  if (part.filename?.trim()) out.push(part.filename.trim().slice(0, 80));
  for (const p of part.parts ?? []) attachmentNames(p, out);
  return out;
}

export class GmailAdapter {
  private readonly t: GmailReadTransport;
  private readonly o: Required<Omit<AdapterOptions, "resolveMessageIdHeader" | "isAutomatedSender" | "isReauthError">> & Pick<AdapterOptions, "resolveMessageIdHeader" | "isAutomatedSender" | "isReauthError">;
  /** Message-ID header to Gmail id, for the messages seen in this process. The caller may extend it via resolveMessageIdHeader. */
  readonly messageIdIndex = new Map<string, string>();

  constructor(transport: GmailReadTransport, opts: AdapterOptions) {
    this.t = transport;
    this.o = { now: () => new Date().toISOString(), backfillDays: 14, backfillPageSize: 50, maxBackfillPagesPerPull: 2, maxHistoryPages: 20, ...opts };
  }

  /** A failed token refresh (invalid_grant) or a 401: the connection needs the user, nothing else can be done. */
  isReauth(err: unknown): boolean {
    if (err instanceof GmailReadError) return err.kind === "auth";
    const named = this.o.isReauthError ?? ((e: unknown) => (e as { name?: string } | null)?.name === "ReconnectRequiredError");
    return named(err);
  }

  /**
   * Background check: was any message ADDED or DELETED since `historyId` (the stored cursor)? One GET /history filtered
   * to those two types, at most one record (2 quota units). Label-only changes (read, archive, star, trash) answer "no":
   * pull() would re-describe those messages and ingest drops them as duplicates (the revision is subject|date|Message-ID),
   * so a full run for them changes nothing. Throws the transport's errors (an expired cursor is a 404); the caller then
   * falls back to a full run, which turns them into outcomes (re-list, transient failure, reconnect).
   */
  async mailChangedSince(historyId: string): Promise<boolean> {
    const params = new URLSearchParams({ startHistoryId: historyId, maxResults: "1" });
    params.append("historyTypes", "messageAdded");
    params.append("historyTypes", "messageDeleted");
    const res = await this.t.get<HistoryPage>(`/history?${params}`);
    return (res.history ?? []).length > 0 || Boolean(res.nextPageToken);
  }

  /**
   * Recovery 2026-11-05 (src/sentLookup.ts): has the user ever sent mail to this address? One GET /messages that lists
   * ids only (q "in:sent to:<address>", maxResults 1; 5 quota units): no body, no header, nothing stored but the yes/no.
   * The caller passes plain addresses only. Throws the transport's errors (rate limits are retried there first).
   */
  async sentToAddress(address: string): Promise<boolean> {
    const params = new URLSearchParams({ q: `in:sent to:${address}`, maxResults: "1" });
    const res = await this.t.get<{ messages?: { id: string }[] }>(`/messages?${params}`);
    return (res.messages ?? []).length > 0;
  }

  /** One bounded pull. Never throws for provider conditions: they are outcomes, so the caller can set the lease. */
  async pull(cursor: Cursor): Promise<PullResult> {
    const stats = { historyPages: 0, listPages: 0, metadataReads: 0, changed: 0, duplicatesDropped: 0 };
    const result = (outcome: PullOutcome, events: PullEvent[], deleted: string[], next: Cursor): PullResult => ({ outcome, events, deletedObjectIds: deleted, cursor: next, stats });
    try {
      // First contact, or backfill still running: anchor the cursor now, then read a bounded window by date.
      if (!cursor.historyId || !cursor.backfillComplete) {
        const historyId = cursor.historyId ?? (await this.t.get<{ historyId: string }>("/profile")).historyId;
        const page = await this.listRecent(cursor.backfillPageToken, this.o.maxBackfillPagesPerPull, stats);
        const { events, deleted } = await this.describe(page.ids, stats);
        const complete = page.nextPageToken === undefined;
        return result(complete ? "ok" : "backfilling", events, deleted, { historyId, backfillPageToken: page.nextPageToken ?? null, backfillComplete: complete });
      }
      // Incremental: page history to completion, up to the cap.
      const changed = new Set<string>(); const deleted = new Set<string>();
      let pageToken: string | undefined; let newHistoryId = cursor.historyId; let overflow = false;
      for (let page = 0; ; page++) {
        if (page >= this.o.maxHistoryPages) { overflow = true; break; }
        const params = new URLSearchParams({ startHistoryId: cursor.historyId, maxResults: "100" });
        if (pageToken) params.set("pageToken", pageToken);
        const res = await this.t.get<HistoryPage>(`/history?${params}`);
        stats.historyPages++;
        for (const h of res.history ?? []) {
          for (const a of h.messagesAdded ?? []) changed.add(a.message.id);
          for (const a of h.labelsAdded ?? []) changed.add(a.message.id);
          for (const a of h.labelsRemoved ?? []) changed.add(a.message.id);
          for (const a of h.messagesDeleted ?? []) { deleted.add(a.message.id); changed.delete(a.message.id); }
        }
        if (res.historyId) newHistoryId = res.historyId;
        pageToken = res.nextPageToken;
        if (!pageToken) break;
      }
      if (overflow) return this.relist(cursor, "history_overflow_relisted", stats);
      stats.changed = changed.size;
      const { events, deleted: gone } = await this.describe([...changed], stats);
      return result("ok", events, [...new Set([...deleted, ...gone])], { ...cursor, historyId: newHistoryId });
    } catch (err) {
      if (this.isReauth(err)) return result("reauth_required", [], [], cursor);
      if (!(err instanceof GmailReadError)) throw err;
      if (err.kind === "not_found" && cursor.historyId && cursor.backfillComplete) return this.relist(cursor, "history_expired_relisted", stats);
      return result("transient_failure", [], [], cursor); // rate limit past every retry, 5xx, or other: nothing advances
    }
  }

  /** Expired or overflowing anchor: re-anchor at the current profile historyId and re-list recent mail by date. */
  private async relist(cursor: Cursor, outcome: PullOutcome, stats: PullResult["stats"]): Promise<PullResult> {
    const { historyId } = await this.t.get<{ historyId: string }>("/profile");
    const page = await this.listRecent(null, this.o.maxBackfillPagesPerPull, stats);
    const { events, deleted } = await this.describe(page.ids, stats);
    return { outcome, events, deletedObjectIds: deleted, cursor: { historyId, backfillPageToken: null, backfillComplete: true }, stats };
  }

  private async listRecent(startToken: string | null, maxPages: number, stats: PullResult["stats"]): Promise<{ ids: string[]; nextPageToken?: string }> {
    const ids: string[] = []; let token = startToken ?? undefined;
    for (let page = 0; page < maxPages; page++) {
      const params = new URLSearchParams({ q: `newer_than:${this.o.backfillDays}d -in:chats -in:drafts`, maxResults: String(this.o.backfillPageSize) });
      if (token) params.set("pageToken", token);
      const res = await this.t.get<{ messages?: { id: string }[]; nextPageToken?: string }>(`/messages?${params}`);
      stats.listPages++;
      ids.push(...(res.messages ?? []).map((m) => m.id));
      token = res.nextPageToken;
      if (!token) break;
    }
    return { ids, nextPageToken: token };
  }

  /** Metadata for each id (never a body); a 404 means the message is gone. Duplicates within a pull are dropped. */
  private async describe(ids: string[], stats: PullResult["stats"]): Promise<{ events: PullEvent[]; deleted: string[] }> {
    const events: PullEvent[] = []; const deleted: string[] = []; const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) { stats.duplicatesDropped++; continue; }
      seen.add(id);
      let msg: GmailMessage;
      try { msg = await this.t.get<GmailMessage>(`/messages/${id}?format=metadata&${META_HEADERS}`); stats.metadataReads++; }
      catch (err) { if (err instanceof GmailReadError && err.kind === "not_found") { deleted.push(id); continue; } throw err; }
      const h = this.headersOf(msg);
      if (h.messageIdHeader) this.messageIdIndex.set(h.messageIdHeader, h.id);
      events.push({ event: this.toEvent(h), category: this.o.classify(h), labelIds: h.labelIds });
    }
    return { events, deleted };
  }

  headersOf(msg: GmailMessage): MessageHeaders {
    const hs = msg.payload?.headers;
    const from = parseAddress(header(hs, "From"));
    const labelIds = msg.labelIds ?? [];
    const automated = this.o.isAutomatedSender ?? ((e: string) => DEFAULT_AUTOMATED.test(e.split("@")[0] ?? ""));
    return {
      id: msg.id, threadId: msg.threadId, fromName: from.name, fromEmail: from.email,
      subject: header(hs, "Subject") || "(no subject)",
      receivedAt: new Date(Number(msg.internalDate ?? Date.now())).toISOString(),
      inInbox: labelIds.includes("INBOX"), unread: labelIds.includes("UNREAD"),
      // "Sent by me" is account-backed: the message carries the mailbox's own SENT label. A From header equal to the
      // user's address proves nothing (it can be forged, and web forms use it).
      sentByMe: labelIds.includes("SENT"),
      hasListUnsubscribe: header(hs, "List-Unsubscribe") !== "",
      isFromNoReply: automated(from.email), labelIds,
      to: addresses(header(hs, "To")), cc: addresses(header(hs, "Cc")),
      messageIdHeader: header(hs, "Message-ID").trim(), inReplyTo: header(hs, "In-Reply-To").trim(),
    };
  }

  /** Metadata to event. Revision is stable across label changes so an unchanged message is never re-read by a model. */
  toEvent(h: MessageHeaders): IncomingEvent {
    const participants = [...new Set([h.fromEmail, ...h.to, ...h.cc].map((a) => a.toLowerCase()).filter(Boolean))];
    const replyTo = h.inReplyTo ? this.messageIdIndex.get(h.inReplyTo) ?? this.o.resolveMessageIdHeader?.(h.inReplyTo) : undefined;
    return {
      tenantId: this.o.tenantId, userId: this.o.userId, source: "gmail", type: h.sentByMe ? "message.sent" : "message.received",
      providerRef: { connector: "gmail", accountId: this.o.accountId, objectId: h.id, containerId: h.threadId, revision: sha256(`${h.subject}|${h.receivedAt}|${h.messageIdHeader}`).slice(0, 12) },
      occurredAt: h.receivedAt,
      meta: { author: h.fromEmail, participants, title: h.subject, replyTo, tokens: [...new Set(h.subject.match(TOKEN_RE) ?? [])], links: [], attachmentNames: [] },
    };
  }

  /** Just-in-time content read for understanding. The caller must not store what it gets back. */
  async fetchBody(objectId: string): Promise<{ body: string; attachmentNames: string[] }> {
    const msg = await this.t.get<GmailMessage>(`/messages/${objectId}?format=full`);
    return { body: extractText(msg.payload).slice(0, BODY_CAP), attachmentNames: attachmentNames(msg.payload) };
  }

  /** Everyone on any message of the thread (headers only), for the audience of a threaded reply. */
  async threadParticipants(threadId: string): Promise<string[]> {
    const t = await this.t.get<{ messages?: GmailMessage[] }>(`/threads/${threadId}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc`);
    const out = new Set<string>();
    for (const m of t.messages ?? []) { const hs = m.payload?.headers; [parseAddress(header(hs, "From")).email, ...addresses(header(hs, "To")), ...addresses(header(hs, "Cc"))].filter(Boolean).forEach((a) => out.add(a)); }
    return [...out];
  }
}
