/**
 * Recorded-response fixtures for the Gmail adapter (Phase 3A-0). Every mailbox, address and message is
 * synthetic. A ScriptedFetch answers the transport's GETs from a script keyed by endpoint path, so the
 * real transport (retry, logging, GET-only) is exercised against responses that never came from Google.
 */
import type { ReadFetch, ReadResponse } from "../src/connectors/gmailTransport.ts";
import { GMAIL_API } from "../src/connectors/gmailTransport.ts";

export interface Scripted { status: number; body?: unknown; headers?: Record<string, string> }
/** A script: for each path (with query) a queue of responses, consumed in order; the last one repeats. */
export type Script = Record<string, Scripted[]>;

export class ScriptedFetch {
  readonly calls: { url: string; init: { headers: Record<string, string>; method?: string } }[] = [];
  private readonly script: Script;
  constructor(script: Script) { this.script = script; }
  readonly fetch: ReadFetch = async (url, init) => {
    this.calls.push({ url, init });
    const path = url.startsWith(GMAIL_API) ? url.slice(GMAIL_API.length) : url;
    const queue = this.script[path] ?? this.script[path.split("?")[0]!];
    if (!queue || queue.length === 0) return respond({ status: 404, body: { error: { errors: [{ reason: "notFound" }] } } });
    const next = queue.length > 1 ? queue.shift()! : queue[0]!;
    return respond(next);
  };
}
function respond(s: Scripted): ReadResponse {
  const headers = new Map(Object.entries(s.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  return { status: s.status, ok: s.status >= 200 && s.status < 300, headers: { get: (n) => headers.get(n.toLowerCase()) ?? null }, json: async () => s.body ?? {} };
}

export const SELF = "sam@syncorp.example";
export const MARTA = "marta@caldera-bank.example";
export const IKER = "iker@syncorp.example";
export const BOT = "noreply@shop.example";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");

export interface SynthMessage { id: string; threadId: string; from: string; to: string[]; cc?: string[]; subject: string; at: string; messageId?: string; inReplyTo?: string; labels?: string[]; body?: string; listUnsubscribe?: boolean; attachment?: string }

/** A Gmail `messages.get` payload for format=metadata or format=full. */
export function gmailMessage(m: SynthMessage, format: "metadata" | "full"): unknown {
  const headers = [
    { name: "From", value: m.from }, { name: "To", value: m.to.join(", ") }, { name: "Subject", value: m.subject },
    { name: "Date", value: new Date(m.at).toUTCString() }, { name: "Message-ID", value: m.messageId ?? `<${m.id}@mail.example>` },
    ...(m.cc?.length ? [{ name: "Cc", value: m.cc.join(", ") }] : []),
    ...(m.inReplyTo ? [{ name: "In-Reply-To", value: m.inReplyTo }] : []),
    ...(m.listUnsubscribe ? [{ name: "List-Unsubscribe", value: "<mailto:unsub@shop.example>" }] : []),
  ];
  const payload = format === "metadata" ? { headers } : {
    headers, mimeType: "multipart/mixed",
    parts: [{ mimeType: "text/plain", body: { data: b64(m.body ?? "") } }, ...(m.attachment ? [{ mimeType: "application/pdf", filename: m.attachment, body: {} }] : [])],
  };
  return { id: m.id, threadId: m.threadId, labelIds: m.labels ?? ["INBOX", "UNREAD"], internalDate: String(Date.parse(m.at)), payload };
}

export const META_Q = "format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=Message-ID&metadataHeaders=In-Reply-To&metadataHeaders=List-Unsubscribe";
export const metaPath = (id: string) => `/messages/${id}?${META_Q}`;
export const fullPath = (id: string) => `/messages/${id}?format=full`;
export const listPath = (token?: string, size = 50, days = 14) => `/messages?q=${encodeURIComponent(`newer_than:${days}d -in:chats -in:drafts`).replace(/%20/g, "+")}&maxResults=${size}${token ? `&pageToken=${token}` : ""}`;
export const historyPath = (start: string, token?: string) => `/history?startHistoryId=${start}&maxResults=100${token ? `&pageToken=${token}` : ""}`;

/** The synthetic mailbox: a customer question, a teammate reply, the user's reply, a newsletter and a notification. */
export const MAILBOX: SynthMessage[] = [
  { id: "m1", threadId: "th1", from: `Marta Vidal <${MARTA}>`, to: [SELF], cc: [IKER], subject: "Data residency question REQ-4471", at: "2026-10-01T08:00:00.000Z", messageId: "<m1@caldera>", body: "Hi Sam, could you confirm where the data is stored and when the migration completes? We need this before tomorrow. Reference ZXCANARY1." },
  { id: "m2", threadId: "th1", from: `Iker Soto <${IKER}>`, to: [MARTA], cc: [SELF], subject: "Re: Data residency question REQ-4471", at: "2026-10-01T08:30:00.000Z", messageId: "<m2@syncorp>", inReplyTo: "<m1@caldera>", body: "Marta, the data is stored in Frankfurt (EU). Sam will confirm the migration date. Reference ZXCANARY4." },
  { id: "n1", threadId: "th2", from: `Shop <${BOT}>`, to: [SELF], subject: "Your weekly deals", at: "2026-10-01T07:00:00.000Z", listUnsubscribe: true, labels: ["INBOX", "CATEGORY_PROMOTIONS"], body: "20% off everything. ZXCANARY9." },
  { id: "s1", threadId: "th1", from: `Sam Rivera <${SELF}>`, to: [MARTA], cc: [IKER], subject: "Re: Data residency question REQ-4471", at: "2026-10-01T09:06:00.000Z", messageId: "<s1@syncorp>", inReplyTo: "<m2@syncorp>", labels: ["SENT"], body: "Marta, the data is stored in Frankfurt (EU) and the migration completes on 15 November. ZXCANARY7.", attachment: "residency-note.pdf" },
];

/** Metadata responses for every message in a set, under the exact query the adapter sends. */
export function metadataScript(messages: SynthMessage[]): Script {
  return Object.fromEntries(messages.map((m) => [metaPath(m.id), [{ status: 200, body: gmailMessage(m, "metadata") }]]));
}

/** A history page with one messagesAdded record per id (plus optional deletions). */
export function historyPage(ids: string[], historyId: string, nextPageToken?: string, deletedIds: string[] = []): unknown {
  return {
    history: [...ids.map((id) => ({ id: `h-${id}`, messagesAdded: [{ message: { id, threadId: "th-x" } }] })), ...deletedIds.map((id) => ({ id: `hd-${id}`, messagesDeleted: [{ message: { id, threadId: "th-x" } }] }))],
    historyId, nextPageToken,
  };
}
