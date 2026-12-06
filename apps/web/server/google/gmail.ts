/**
 * Gmail REST client — plain fetch against the Gmail v1 API, no SDK.
 * Every call now requires an explicit GoogleAccountContext (Phase 1): the
 * token comes from that account's broker entry, the gmail capability is
 * checked against ACTUALLY granted scopes, and there is no module-global
 * token state anywhere — concurrent users cannot cross.
 */
import type { GoogleAccountContext } from "./accountContext";
import { isAutomatedSender } from "./automatedSender";
import type { NormalizedMessage } from "../types";
import { addressList, readableBody, readableHtml } from "./readable";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";

interface GmailHeader {
  name: string;
  value: string;
}
interface GmailPart {
  mimeType?: string;
  filename?: string;
  body?: { data?: string };
  parts?: GmailPart[];
}
interface GmailMessage {
  id: string;
  threadId: string;
  snippet?: string;
  labelIds?: string[];
  internalDate?: string;
  payload?: GmailPart & { headers?: GmailHeader[] };
}

/**
 * Typed Gmail failure carrying ONLY what diagnosis needs: HTTP status, Google's
 * error code/status and `error.errors[0].reason`, plus the endpoint with its
 * query string stripped (message ids are opaque; search terms are ours, but
 * neither belongs in a log line). Never tokens, headers or payloads.
 */
export class GmailApiError extends Error {
  readonly status: number;
  readonly reason: string;
  readonly googleStatus: string;
  /** Google's Retry-After, in ms, when the response carried one (2026-09-23). */
  readonly retryAfterMs: number | undefined;
  constructor(method: string, path: string, status: number, reason: string, googleStatus: string, retryAfterMs?: number) {
    super(`Gmail API ${method} ${path.split("?")[0]} failed (${status}) reason=${reason} status=${googleStatus}`);
    this.name = "GmailApiError";
    this.status = status; this.reason = reason; this.googleStatus = googleStatus; this.retryAfterMs = retryAfterMs;
  }
  /** Gmail's per-user quota burst: 429, or 403 with a rate-limit reason. Transient — retry, never reconnect. */
  get isRateLimit(): boolean {
    return this.status === 429 || (this.status === 403 && /^(rateLimitExceeded|userRateLimitExceeded)$/.test(this.reason));
  }
}

// Retry budget (2026-09-23): a new user's first sync met 403 rateLimitExceeded that outlasted 4 attempts
// (~8 s of backoff) and lost the whole pass. Six attempts with a 30 s ceiling wait up to ≈1 min in total.
const RETRY_ATTEMPTS = 6;
const RETRY_BASE_MS = 1500; // half-to-full jitter: ≈0.75–1.5 s, 1.5–3 s, 3–6 s, 6–12 s, 12–24 s
const RETRY_MAX_MS = 30_000;
const RETRY_AFTER_MAX_MS = 120_000; // Google's Retry-After is honoured up to this bound
/** Test seam: the retry sleeper (tests replace it so backoff is instant). */
export const retryTiming = { sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

/** The wait before the next attempt: Retry-After when Google sent one, else exponential half-to-full jitter. */
export function rateLimitDelayMs(attempt: number, retryAfterMs: number | undefined, random: () => number = Math.random): number {
  if (retryAfterMs !== undefined && retryAfterMs > 0) return Math.min(retryAfterMs, RETRY_AFTER_MAX_MS);
  const ceiling = Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS);
  return ceiling / 2 + random() * (ceiling / 2); // never a near-zero wait
}

/**
 * Up to RETRY_ATTEMPTS for READ calls, exponential backoff with jitter, Retry-After respected.
 * Only rate-limit failures are retried; everything else (404, 401, scope errors, a reconnect
 * demanded by the token broker) surfaces on the first attempt. Writes are NOT wrapped —
 * a retried modify is a behaviour change the write path must opt into.
 */
async function withRateLimitRetry<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (e) {
      if (!(e instanceof GmailApiError) || !e.isRateLimit || attempt >= RETRY_ATTEMPTS) throw e;
      console.warn(`[gmail] rate-limited (${e.status} ${e.reason}) — retry ${attempt}/${RETRY_ATTEMPTS - 1}`); // content-free
      await retryTiming.sleep(rateLimitDelayMs(attempt, e.retryAfterMs));
    }
  }
}

/**
 * Per-account cap on Gmail GETs in flight (2026-09-23). The sync, the Tidy pump and Ask can all read at
 * once; Gmail's per-user limit is shared by all of them, so the cap is per Google account, not per caller.
 */
export const MAX_CONCURRENT_GETS = 4;
const gates = new Map<string, { active: number; queue: (() => void)[] }>();
async function withGetSlot<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
  const g = gates.get(accountId) ?? { active: 0, queue: [] };
  gates.set(accountId, g);
  if (g.active >= MAX_CONCURRENT_GETS) await new Promise<void>((r) => g.queue.push(r));
  g.active++;
  try {
    return await fn();
  } finally {
    g.active--;
    const next = g.queue.shift();
    if (next) next(); else if (g.active === 0) gates.delete(accountId);
  }
}
/** Test seam: GETs in flight for an account right now. */
export function gmailGetsInFlight(accountId: string): number { return gates.get(accountId)?.active ?? 0; }

/** Parse a Retry-After header (delay-seconds or HTTP-date) into ms; undefined when absent or unusable. */
function retryAfterMs(res: Response): number | undefined {
  const h = res.headers.get("retry-after");
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs)) return secs > 0 ? secs * 1000 : undefined;
  const at = Date.parse(h);
  return Number.isFinite(at) && at > Date.now() ? at - Date.now() : undefined;
}

/** Read the structured reason out of a Google error body; fixed placeholders when absent. Body text is never kept. */
async function gmailFailure(method: string, path: string, res: Response): Promise<GmailApiError> {
  let reason = "unknown", googleStatus = "unknown";
  try {
    const body = (await res.json()) as { error?: { status?: string; code?: number; errors?: { reason?: string }[] } };
    reason = body.error?.errors?.[0]?.reason ?? "none";
    googleStatus = body.error?.status ?? "none";
  } catch { /* non-JSON body — status alone */ }
  // Not logged here: expected 404s (vanished messages/drafts) are tolerated by
  // callers; the route/sync catch blocks log whatever actually fails.
  return new GmailApiError(method, path, res.status, reason, googleStatus, retryAfterMs(res));
}

export async function gmailGet<T>(ctx: GoogleAccountContext, path: string): Promise<T> {
  ctx.requireCapability("gmail"); // fails closed when the scope wasn't granted
  return withRateLimitRetry(() => withGetSlot(ctx.account.id, async () => {
    const token = await ctx.accessToken();
    const res = await fetch(`${API}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) { if (res.status === 401) ctx.tokenRefused?.(); throw await gmailFailure("GET", path, res); }
    return res.json() as Promise<T>;
  }));
}

/**
 * Per-message tolerance for batch readers (2026-09-23). A 404 means the message is gone (skip, as
 * before). A rate limit that outlasts every retry is reported through `onThrottled` and the message
 * is skipped for THIS pass — when the caller opts in; without the hook the error still propagates,
 * because a caller that reads preconditions must never mistake "throttled" for "absent".
 */
export interface BatchReadOptions { onThrottled?: (id: string) => void }
function tolerate<T>(id: string, opts: BatchReadOptions | undefined): (e: unknown) => T | null {
  return (e: unknown) => {
    if (e instanceof Error && /\(404\)/.test(e.message)) return null;
    if (opts?.onThrottled && e instanceof GmailApiError && e.isRateLimit) { opts.onThrottled(id); return null; }
    throw e;
  };
}

async function gmailPost<T>(ctx: GoogleAccountContext, path: string, body: unknown): Promise<T> {
  ctx.requireCapability("gmail");
  const token = await ctx.accessToken();
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) { if (res.status === 401) ctx.tokenRefused?.(); throw await gmailFailure("POST", path, res); }
  return (res.status === 204 ? {} : res.json()) as Promise<T>;
}

/** Find-or-create a label by name; returns its id. Never touches messages. */
/** Read-only label lookup by name (never creates) — what reconciliation uses to verify an applied label. */
export async function findLabelId(ctx: GoogleAccountContext, name: string): Promise<string | undefined> {
  const { labels } = await gmailGet<{ labels?: { id: string; name: string }[] }>(ctx, "/labels");
  return labels?.find((l) => l.name === name)?.id;
}

export async function ensureLabel(ctx: GoogleAccountContext, name: string): Promise<string> {
  const { labels } = await gmailGet<{ labels?: { id: string; name: string }[] }>(ctx, "/labels");
  const existing = labels?.find((l) => l.name === name);
  if (existing) return existing.id;
  const created = await gmailPost<{ id: string }>(ctx, "/labels", {
    name,
    labelListVisibility: "labelShow",
    messageListVisibility: "show",
  });
  return created.id;
}

/**
 * The ONLY mutation this app performs: add/remove labels on explicit message
 * ids (archive = remove INBOX). Fully reversible by swapping the two arrays.
 * Deletion endpoints are deliberately not implemented anywhere.
 */
export async function batchModifyLabels(
  ctx: GoogleAccountContext,
  ids: string[],
  addLabelIds: string[],
  removeLabelIds: string[],
): Promise<void> {
  if (ids.length === 0 || ids.length > 50) {
    throw new Error(`batchModifyLabels: refusing batch of ${ids.length} (allowed 1–50).`);
  }
  await gmailPost(ctx, "/messages/batchModify", { ids, addLabelIds, removeLabelIds });
}

/**
 * Release 111 (owner's decision, 19 Nov 2026): move one message to Gmail's Trash, or bring it back. Gmail's own
 * documented endpoints (messages.trash / messages.untrash); the scope is the gmail.modify the app already holds.
 * Trash is recoverable for 30 days, after which Gmail deletes the message itself. Nothing here deletes: there is
 * still no call to messages.delete anywhere. Only the action engine's TRASH_MESSAGE / RESTORE_MESSAGE call these.
 */
export async function trashMessage(ctx: GoogleAccountContext, id: string): Promise<void> {
  await gmailPost(ctx, `/messages/${encodeURIComponent(id)}/trash`, {});
}
export async function untrashMessage(ctx: GoogleAccountContext, id: string): Promise<void> {
  await gmailPost(ctx, `/messages/${encodeURIComponent(id)}/untrash`, {});
}

/** Signed-in profile — identity + historyId anchor for incremental sync. */
export async function fetchProfile(ctx: GoogleAccountContext): Promise<{ emailAddress: string; historyId: string }> {
  return gmailGet<{ emailAddress: string; historyId: string }>(ctx, "/profile");
}

/** One page of message ids for a query — the backlog inventory primitive. */
export async function listMessageIds(
  ctx: GoogleAccountContext,
  q: string,
  maxResults: number,
  pageToken?: string,
): Promise<{ ids: string[]; nextPageToken?: string; resultSizeEstimate: number }> {
  const params = new URLSearchParams({ q, maxResults: String(maxResults) });
  if (pageToken) params.set("pageToken", pageToken);
  const list = await gmailGet<{
    messages?: { id: string }[];
    nextPageToken?: string;
    resultSizeEstimate?: number;
  }>(ctx, `/messages?${params}`);
  return {
    ids: (list.messages ?? []).map((m) => m.id),
    nextPageToken: list.nextPageToken,
    resultSizeEstimate: list.resultSizeEstimate ?? 0,
  };
}

/** Headers-only view of one message — never fetches the body. */
export interface MessageMetadata {
  id: string;
  threadId: string;
  fromName: string;
  fromEmail: string;
  subject: string;
  receivedAt: string;
  inInbox: boolean;
  unread: boolean;
  sentByMe: boolean;
  hasListUnsubscribe: boolean;
  isFromNoReply: boolean;
  /** Gmail's own labels (CATEGORY_*, IMPORTANT, STARRED…) — first-class input. */
  labelIds: string[];
}

const META_HEADERS = "metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=List-Unsubscribe";

/** Batch metadata fetch (format=metadata — bodies are never transferred). */
export async function fetchMetadataBatch(ctx: GoogleAccountContext, ids: string[], myEmail: string, opts?: BatchReadOptions): Promise<MessageMetadata[]> {
  const out: MessageMetadata[] = [];
  const BATCH = 4; // 5 → 4 (2026-09-23): matches the per-account in-flight cap; first syncs favour pacing over speed
  // Pace batches: 4 gets × 5 units every ~400 ms ≈ 50 units/s, well under Gmail's 250 units/s per-user budget
  // even while the pump or Ask reads in parallel.
  const PACE_MS = 400; // 250 → 400 ms (2026-09-05): the V2 pump + sync together still tripped the per-user burst limit
  for (let i = 0; i < ids.length; i += BATCH) {
    // A message can vanish between list/history and fetch (deleted, spam purge):
    // a 404 skips that id instead of failing the whole sync (UAT fix 2026-08-15).
    const batch = (
      await Promise.all(
        ids.slice(i, i + BATCH).map((id) =>
          gmailGet<GmailMessage>(ctx, `/messages/${id}?format=metadata&${META_HEADERS}`).catch(tolerate<GmailMessage>(id, opts)),
        ),
      )
    ).filter((m): m is GmailMessage => m !== null);
    if (i + BATCH < ids.length) await retryTiming.sleep(PACE_MS);
    for (const msg of batch) {
      const headers = msg.payload?.headers;
      const from = parseAddress(header(headers, "From"));
      out.push({
        id: msg.id,
        threadId: msg.threadId,
        fromName: from.name,
        fromEmail: from.email,
        subject: header(headers, "Subject") || "(no subject)",
        receivedAt: new Date(Number(msg.internalDate ?? Date.now())).toISOString(),
        inInbox: (msg.labelIds ?? []).includes("INBOX"),
        unread: (msg.labelIds ?? []).includes("UNREAD"),
        sentByMe: from.email === myEmail.toLowerCase(),
        hasListUnsubscribe: header(headers, "List-Unsubscribe") !== "",
        isFromNoReply: isAutomatedSender(from.email),
        labelIds: msg.labelIds ?? [],
      });
    }
  }
  return out;
}

/**
 * Brief phase 5: thread ids of the last 12 months, one page at a time (format: ids only).
 */
export async function listThreadIds(ctx: GoogleAccountContext, q: string, maxResults: number, pageToken?: string): Promise<{ ids: string[]; nextPageToken?: string }> {
  const params = new URLSearchParams({ q, maxResults: String(maxResults) });
  if (pageToken) params.set("pageToken", pageToken);
  const r = await gmailGet<{ threads?: { id: string }[]; nextPageToken?: string }>(ctx, `/threads?${params}`);
  return { ids: (r.threads ?? []).map((t) => t.id), ...(r.nextPageToken ? { nextPageToken: r.nextPageToken } : {}) };
}

/** Release 102 (People): one thread's subject, newest date and size, headers only (no bodies), for a person's history. */
export async function fetchThreadSummary(ctx: GoogleAccountContext, threadId: string): Promise<{ threadId: string; subject: string; latestAt: string; messages: number; latestId: string } | null> {
  const t = await gmailGet<{ messages?: GmailMessage[] }>(ctx, `/threads/${encodeURIComponent(threadId)}?format=metadata&metadataHeaders=Subject`).catch((e: unknown) => { if ((e as { status?: number }).status === 404) return null; throw e; });
  const msgs = t?.messages ?? [];
  if (!msgs.length) return null;
  const newest = msgs.reduce((a, m) => (Number(m.internalDate ?? 0) >= Number(a.internalDate ?? 0) ? m : a));
  return { threadId, subject: header(msgs[0]!.payload?.headers, "Subject"), latestAt: new Date(Number(newest.internalDate ?? 0)).toISOString(), messages: msgs.length, latestId: newest.id };
}

/** One thread's headers (format=metadata: bodies are never transferred), for reply times and one-click unsubscribe. */
export interface ScanMessage { id: string; threadId: string; from: string; to: string[]; at: string; sentByMe: boolean; listUnsubscribe: string; listUnsubscribePost: string; authenticationResults: string }
const SCAN_HEADERS = ["From", "To", "Cc", "List-Unsubscribe", "List-Unsubscribe-Post", "Authentication-Results"].map((h) => `metadataHeaders=${encodeURIComponent(h)}`).join("&");
export async function fetchScanThread(ctx: GoogleAccountContext, threadId: string, myEmail: string): Promise<ScanMessage[]> {
  const t = await gmailGet<{ messages?: GmailMessage[] }>(ctx, `/threads/${encodeURIComponent(threadId)}?format=metadata&${SCAN_HEADERS}`).catch((e: unknown) => {
    if ((e as { status?: number }).status === 404) return { messages: [] };
    throw e;
  });
  return (t.messages ?? []).map((msg) => {
    const headers = msg.payload?.headers;
    const from = parseAddress(header(headers, "From")).email;
    return {
      id: msg.id, threadId: msg.threadId, from, at: new Date(Number(msg.internalDate ?? 0)).toISOString(), sentByMe: from === myEmail.toLowerCase(),
      to: [...addressList(header(headers, "To")), ...addressList(header(headers, "Cc"))],
      listUnsubscribe: header(headers, "List-Unsubscribe"), listUnsubscribePost: header(headers, "List-Unsubscribe-Post"), authenticationResults: header(headers, "Authentication-Results"),
    };
  });
}

/** One message's unsubscribe headers, re-read at the moment the owner taps Unsubscribe (format=metadata). */
export async function fetchUnsubscribeHeaders(ctx: GoogleAccountContext, messageId: string): Promise<{ listUnsubscribe: string; listUnsubscribePost: string; authenticationResults: string } | null> {
  const msg = await gmailGet<GmailMessage>(ctx, `/messages/${encodeURIComponent(messageId)}?format=metadata&${SCAN_HEADERS}`).catch((e: unknown) => {
    if ((e as { status?: number }).status === 404) return null;
    throw e;
  });
  if (!msg) return null;
  const headers = msg.payload?.headers;
  return { listUnsubscribe: header(headers, "List-Unsubscribe"), listUnsubscribePost: header(headers, "List-Unsubscribe-Post"), authenticationResults: header(headers, "Authentication-Results") };
}

/** Full-body fetch for an explicit id list (the "only when required" path). */
export async function fetchMessagesById(ctx: GoogleAccountContext, ids: string[], myEmail: string, opts?: BatchReadOptions): Promise<NormalizedMessage[]> {
  const out: NormalizedMessage[] = [];
  const BATCH = 4; // 10 → 4 (2026-09-23): full bodies are the heaviest reads; paced like metadata
  const PACE_MS = 400;
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = (await Promise.all(
      ids.slice(i, i + BATCH).map((id) => gmailGet<GmailMessage>(ctx, `/messages/${id}?format=full`).catch(tolerate<GmailMessage>(id, opts))),
    )).filter((m): m is GmailMessage => m !== null);
    if (i + BATCH < ids.length) await retryTiming.sleep(PACE_MS);
    out.push(...batch.map((m) => toNormalized(m, myEmail)));
  }
  return out.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
}

/**
 * One message for its owner to read (V4 / Dock original, never stored): the normalised fields, but the body is the
 * whole readable text (readable.ts) and To/Cc respect quoted names. The 4,000-character text the pipeline stores and
 * classifies is untouched. undefined when Gmail no longer has it.
 */
export async function fetchMessageForReading(ctx: GoogleAccountContext, id: string, myEmail: string): Promise<(NormalizedMessage & { cc: string[]; html: string | null }) | undefined> {
  const m = await gmailGet<GmailMessage>(ctx, `/messages/${id}?format=full`).catch(tolerate<GmailMessage>(id, undefined));
  if (!m) return undefined;
  const h = m.payload?.headers;
  return { ...toNormalized(m, myEmail), bodyText: readableBody(m.payload), html: readableHtml(m.payload), to: addressList(header(h, "To")), cc: addressList(header(h, "Cc")) };
}

/**
 * Incremental change feed since a historyId. Returns changed message ids, or
 * null when the anchor expired (Gmail 404) — caller falls back to a re-list.
 */
export async function fetchHistorySince(
  ctx: GoogleAccountContext,
  startHistoryId: string,
): Promise<{ changedIds: string[]; deletedIds: string[]; newHistoryId: string } | null> {
  try {
    const changed = new Set<string>();
    const deleted = new Set<string>(); // permanently deleted / purged — the index must forget them (2026-09-06)
    let pageToken: string | undefined;
    let newHistoryId = startHistoryId;
    for (let page = 0; page < 10; page++) {
      const params = new URLSearchParams({ startHistoryId, maxResults: "100" });
      if (pageToken) params.set("pageToken", pageToken);
      type Ref = { message: { id: string } };
      const res = await gmailGet<{
        history?: { messagesAdded?: Ref[]; messagesDeleted?: Ref[]; labelsAdded?: Ref[]; labelsRemoved?: Ref[] }[];
        historyId?: string;
        nextPageToken?: string;
      }>(ctx, `/history?${params}`);
      // Label changes (archive, tidy labels, read state) matter as much as
      // new mail — the index must reflect them or Tidy counts go stale.
      for (const h of res.history ?? []) {
        for (const a of h.messagesAdded ?? []) changed.add(a.message.id);
        for (const a of h.labelsAdded ?? []) changed.add(a.message.id);
        for (const a of h.labelsRemoved ?? []) changed.add(a.message.id);
        for (const a of h.messagesDeleted ?? []) deleted.add(a.message.id);
      }
      if (res.historyId) newHistoryId = res.historyId;
      pageToken = res.nextPageToken;
      if (!pageToken) break;
    }
    return { changedIds: [...changed], deletedIds: [...deleted], newHistoryId };
  } catch {
    return null; // expired anchor or transient error — caller re-lists recent mail
  }
}

/** Base64url → utf8 (Gmail body encoding). */
function decodeBody(data?: string): string {
  if (!data) return "";
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

/** Walk MIME parts; prefer text/plain, fall back to stripped text/html. */
function extractText(part?: GmailPart): string {
  if (!part) return "";
  if (part.mimeType === "text/plain" && part.body?.data) return decodeBody(part.body.data);
  if (part.parts) {
    for (const p of part.parts) {
      const text = extractText(p);
      if (text) return text;
    }
  }
  if (part.mimeType === "text/html" && part.body?.data) {
    return decodeBody(part.body.data)
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/\s+/g, " ");
  }
  return "";
}

function header(headers: GmailHeader[] | undefined, name: string): string {
  return headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}

/** "Name <a@b.com>" → parts. */
export function parseAddress(raw: string): { name: string; email: string } {
  const match = raw.match(/^\s*"?([^"<]*)"?\s*<([^>]+)>/);
  const addr = match?.[2];
  if (addr) return { name: (match?.[1] ?? "").trim() || addr, email: addr.toLowerCase() };
  const email = raw.trim().toLowerCase();
  return { name: email.split("@")[0] ?? email, email };
}

function toNormalized(msg: GmailMessage, myEmail: string): NormalizedMessage {
  const headers = msg.payload?.headers;
  const from = parseAddress(header(headers, "From"));
  const bodyText = extractText(msg.payload).slice(0, 4000); // cap: never store full bodies
  return {
    id: msg.id,
    threadId: msg.threadId,
    from,
    to: header(headers, "To")
      .split(",")
      .map((a) => parseAddress(a).email)
      .filter(Boolean),
    subject: header(headers, "Subject") || "(no subject)",
    snippet: msg.snippet ?? "",
    bodyText,
    receivedAt: new Date(Number(msg.internalDate ?? Date.now())).toISOString(),
    labelIds: msg.labelIds ?? [],
    hasListUnsubscribe: header(headers, "List-Unsubscribe") !== "",
    isFromNoReply: isAutomatedSender(from.email),
    // Release 110: Gmail's own Sent label decides too, so mail sent from an alias (or read with no profile address at
    // hand) is still the owner's; the From comparison alone called such mail "from someone else".
    isSentByMe: (msg.labelIds ?? []).includes("SENT") || (myEmail !== "" && from.email === myEmail.toLowerCase()),
    attachmentNames: attachmentNames(msg.payload),
  };
}

/** Attachment FILENAMES only (no bytes, no content): a ticket that is only a PDF can still say so. */
function attachmentNames(part?: GmailPart, out: string[] = []): string[] {
  if (!part || out.length >= 5) return out;
  if (part.filename && part.filename.trim()) out.push(part.filename.trim().slice(0, 80));
  for (const p of part.parts ?? []) attachmentNames(p, out);
  return out;
}

/**
 * Fetch recent mail: inbox (last 14 days) plus sent (for waiting-on-reply
 * detection). Bounded — one page each, ~120 messages max per sync.
 */
export async function fetchRecentMessages(ctx: GoogleAccountContext, myEmail: string): Promise<NormalizedMessage[]> {
  const queries = [
    { q: "in:inbox newer_than:14d", max: 80 },
    { q: "in:sent newer_than:14d", max: 40 },
  ];
  const ids: string[] = [];
  for (const { q, max } of queries) {
    const list = await gmailGet<{ messages?: { id: string }[] }>(ctx, 
      `/messages?q=${encodeURIComponent(q)}&maxResults=${max}`,
    );
    ids.push(...(list.messages ?? []).map((m) => m.id));
  }
  const unique = [...new Set(ids)];

  // Fetch full messages in small parallel batches (stay under rate limits).
  const out: NormalizedMessage[] = [];
  const BATCH = 10;
  for (let i = 0; i < unique.length; i += BATCH) {
    const batch = await Promise.all(
      unique
        .slice(i, i + BATCH)
        .map((id) => gmailGet<GmailMessage>(ctx, `/messages/${id}?format=full`)),
    );
    out.push(...batch.map((m) => toNormalized(m, myEmail)));
  }
  return out.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
}

/** One message's trusted header view — the ONLY source of draft recipients. */
export interface ThreadMessageHeaders {
  id: string;
  from: { name: string; email: string };
  to: string[];
  cc: string[];
  subject: string;
  /** RFC 822 Message-ID header, for In-Reply-To/References threading. */
  messageIdHeader: string;
  /** Gmail's labels on the message (SENT = the owner sent it, DRAFT = an unsent draft). Release 110. */
  labelIds: string[];
}

/**
 * Thread header view (format=metadata — bodies are never transferred).
 * Recipient derivation for CREATE_DRAFT reads ONLY this, so nothing written
 * inside an email body can introduce an address.
 */
export async function fetchThreadHeaders(ctx: GoogleAccountContext, threadId: string): Promise<ThreadMessageHeaders[]> {
  const t = await gmailGet<{ messages?: GmailMessage[] }>(
    ctx,
    `/threads/${threadId}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Subject&metadataHeaders=Message-ID`,
  );
  return (t.messages ?? []).map((m) => {
    const h = m.payload?.headers;
    const addrs = (raw: string) => raw.split(",").map((a) => parseAddress(a).email).filter(Boolean);
    return {
      id: m.id,
      from: parseAddress(header(h, "From")),
      to: addrs(header(h, "To")),
      cc: addrs(header(h, "Cc")),
      subject: header(h, "Subject"),
      messageIdHeader: header(h, "Message-ID"),
      labelIds: m.labelIds ?? [],
    };
  });
}

/**
 * Create a Gmail DRAFT (drafts.create — sending is ONLY sendDraft below,
 * reachable exclusively through the confirmation-gated SEND_EMAIL action).
 * The caller supplies
 * an already-validated RFC 822 message; this function performs no recipient
 * logic of its own. Returns Gmail's draft + message ids for the audit record.
 */
export async function createDraft(
  ctx: GoogleAccountContext,
  input: { threadId?: string; raw: string },
): Promise<{ draftId: string; messageId: string; threadId: string }> {
  const res = await gmailPost<{ id: string; message?: { id: string; threadId?: string } }>(ctx, "/drafts", {
    // A manual compose has no thread yet — Gmail assigns one on create.
    message: input.threadId ? { threadId: input.threadId, raw: input.raw } : { raw: input.raw },
  });
  return { draftId: res.id, messageId: res.message?.id ?? "", threadId: res.message?.threadId ?? input.threadId ?? "" };
}

/** Header-level view of one draft — the server-authoritative send preview. */
export interface DraftSummary {
  draftId: string;
  messageId: string;
  threadId: string;
  to: string[];
  cc: string[];
  subject: string;
  /** Gmail's own snippet — a short body preview, never the full body. */
  snippet: string;
}

/** Fetch one draft BY ID from this mailbox; null when it does not exist here. */
export async function getDraft(ctx: GoogleAccountContext, draftId: string): Promise<DraftSummary | null> {
  try {
    const res = await gmailGet<{ id: string; message?: GmailMessage }>(
      ctx,
      `/drafts/${encodeURIComponent(draftId)}?format=metadata`,
    );
    const h = res.message?.payload?.headers;
    const addrs = (raw: string) => raw.split(",").map((a) => parseAddress(a).email).filter(Boolean);
    return {
      draftId: res.id,
      messageId: res.message?.id ?? "",
      threadId: res.message?.threadId ?? "",
      to: addrs(header(h, "To")),
      cc: addrs(header(h, "Cc")),
      subject: header(h, "Subject"),
      snippet: res.message?.snippet ?? "",
    };
  } catch (e) {
    if (e instanceof Error && /\(404\)/.test(e.message)) return null; // not this mailbox's draft
    throw e;
  }
}

/**
 * A thread's messages as recovery evidence: labels, Gmail's received time and To/Cc addresses only (no body, no
 * subject). Gmail gives a sent draft a NEW message id and Message-ID header but keeps its thread (V4 e2e, 26 Oct),
 * so the thread is where a lost send can be found. Empty when the thread does not exist in this mailbox.
 */
export async function getThreadSendEvidence(ctx: GoogleAccountContext, threadId: string): Promise<{ id: string; labelIds: string[]; internalDate: number; recipients: string[] }[]> {
  try {
    const res = await gmailGet<{ messages?: GmailMessage[] }>(ctx, `/threads/${encodeURIComponent(threadId)}?format=metadata&metadataHeaders=To&metadataHeaders=Cc`);
    return (res.messages ?? []).map((m) => {
      const h = m.payload?.headers;
      const addrs = [header(h, "To"), header(h, "Cc")].join(",").split(",").map((a) => parseAddress(a).email.toLowerCase()).filter(Boolean);
      return { id: m.id, labelIds: m.labelIds ?? [], internalDate: Number(m.internalDate ?? 0), recipients: addrs };
    });
  } catch (e) {
    if (e instanceof Error && /\(404\)/.test(e.message)) return [];
    throw e;
  }
}

/**
 * Send an EXISTING draft (drafts.send). The message that leaves the mailbox is
 * exactly what the draft holds at Google — no content travels from the client.
 */
export async function sendDraft(
  ctx: GoogleAccountContext,
  draftId: string,
): Promise<{ messageId: string; threadId: string }> {
  const res = await gmailPost<{ id: string; threadId?: string }>(ctx, "/drafts/send", { id: draftId });
  return { messageId: res.id, threadId: res.threadId ?? "" };
}
