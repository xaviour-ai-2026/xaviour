/**
 * Two reads the V4 canvas needs that the vNext API did not serve. Both are read-only, scoped to the signed-in user
 * (session + vNext gate + per-user lock, as every /api/vnext route) and add no table or column.
 *   GET /api/vnext/situations/:id/source/:handle   the original message behind one timeline item, fetched from Gmail on
 *       demand and never stored or logged. The handle must belong to THAT Situation (a handle from another one, or a
 *       stale handle after a rebuild, is 404), the message must be Gmail, and the account must be the user's own.
 *       Returns sender, recipients, date, subject, the plain-text body (capped), the inert HTML when there is one (for
 *       the sandboxed reader) and a link to the thread in Gmail.
 *   GET /api/vnext/history                         the decision journal (vnext_user_actions), reply sends
 *       (vnext_send_decisions) and Compose sends (the action engine's SEND_EMAIL executions keyed "vnext:send:<draftId>",
 *       joined to the COMPOSE_DRAFT that made the draft for recipients and subject), newest first. Engine tables are
 *       tenant-isolated by RLS, so the query also filters on the session's user.
 * This deliberately widens clientDetail.ts's rule (no bodies in the detail): bodies are still never in the detail or
 * the list; they are served one message at a time, only on the user's explicit request.
 */
import type { AuthenticatedUser } from "../identity";
import { withTenantTransaction } from "../db";
import { getVault } from "../vault";
import { contextFor, getBroker } from "../google/accountContext";
import { needsReconnect, NOT_CONNECTED } from "../google/reconnect";
import { fetchMessageForReading } from "../google/gmail";
import { maskTitle } from "../../../../vnext/src/clientProjection.ts";
import type { UserSystem } from "./data";
import type { ApiResult } from "./composeSend";

const BODY_CAP = 20_000;
const HANDLE = /^ev:(evt-\d{1,9})$/;

export interface OriginalMessage {
  from: { name: string; email: string }; to: string[]; cc: string[]; at: string; subject: string; text: string; truncated: boolean;
  attachments: string[]; gmailUrl: string; html: string | null;
}
export type Fetch = (user: AuthenticatedUser, accountId: string, messageId: string) => Promise<{ email: string; message: (import("../types").NormalizedMessage & { cc?: string[]; html?: string | null }) | undefined }>;

/** The production fetch: the user's own account (ownership checked by the vault), Gmail capability, one full message,
 *  read for a person (the whole readable body, not the pipeline's 4,000-character classification text). */
/** One message, read on demand through the user's own Google connection (also used by code on tap). */
export const gmailFetch: Fetch = async (user, accountId, messageId) => {
  const [vault, broker] = [await getVault(), await getBroker()];
  const rec = await vault.requireOwnedAccount(user, accountId);
  const ctx = contextFor(rec, broker);
  ctx.requireCapability("gmail");
  return { email: rec.email, message: await fetchMessageForReading(ctx, messageId, rec.email) };
};

/** GET …/source/:handle. Nothing about the message (not even its subject) is logged. */
export async function originalMessage(user: AuthenticatedUser, loaded: UserSystem, situationId: string, handle: string, fetch: Fetch = gmailFetch): Promise<ApiResult> {
  const ref = sourceRefOf(loaded, situationId, handle);
  return "status" in ref ? ref : readOriginal(user, ref, fetch);
}

export interface SourceRef { accountId: string; objectId: string; containerId?: string; handle: string }
/**
 * Which message a source request names, from the loaded system (release 102: the only part under the user lock; the
 * Gmail read runs after it). `latest` (release 102) is the card's newest message from someone else (else its newest),
 * so the page can show the email at once, without first loading the card's detail.
 */
export function sourceRefOf(loaded: UserSystem, situationId: string, handle: string): SourceRef | ApiResult {
  const mail = loaded.sys.correlator.eventsOf(situationId).filter((e) => e.source === "gmail" && e.providerRef?.objectId && e.providerRef.accountId).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  const m = HANDLE.exec(handle);
  if (!m && handle !== "latest") return { status: 400, body: { error: "invalid_request", reasons: ["HANDLE"] } };
  const event = m ? loaded.sys.correlator.eventsOf(situationId).find((e) => e.id === m[1]) : (mail.filter((e) => !loaded.sys.graph.isSelf(e.meta.author)).at(-1) ?? mail.at(-1));
  if (!event) return { status: 404, body: { error: "not_found", reasons: ["HANDLE"] } };
  const ref = event.providerRef;
  if (event.source !== "gmail" || !ref?.objectId || !ref.accountId) return { status: 404, body: { error: "not_found", reasons: ["NOT_A_MESSAGE"] } };
  return { accountId: ref.accountId, objectId: ref.objectId, containerId: ref.containerId, handle: `ev:${event.id}` };
}

/** The Gmail half of a source request: one message, read for a person, never stored or logged. */
export async function readOriginal(user: AuthenticatedUser, ref: SourceRef, fetch: Fetch = gmailFetch): Promise<ApiResult> {
  try {
    const { email, message } = await fetch(user, ref.accountId, ref.objectId);
    if (!message) { console.log("[vnext] source not_found"); return { status: 404, body: { error: "not_found", reasons: ["GONE"] } }; }
    const text = message.bodyText ?? "";
    const body: OriginalMessage & { handle: string } = {
      handle: ref.handle, from: message.from, to: message.to, cc: message.cc ?? [], at: message.receivedAt, subject: message.subject, text: text.slice(0, BODY_CAP), truncated: text.length > BODY_CAP,
      attachments: message.attachmentNames ?? [], html: message.html ?? null, gmailUrl: `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(email)}#all/${encodeURIComponent(ref.containerId ?? message.threadId)}`,
    };
    console.log("[vnext] source ok");
    return { status: 200, body };
  } catch (err) {
    if (needsReconnect(err)) return NOT_CONNECTED;
    throw err;
  }
}

export interface HistoryEntry { at: string; kind: "decision" | "correction" | "send" | "compose"; action: string; situationId: string | null; title: string; who: string; status?: string; reason?: string | null }
type Rows = {
  actions: { kind: string; action: string; situation_key: string; created_at: Date }[];
  sends: { status: string; reason: string | null; anchor_event_id: string; situation_key: string; updated_at: Date }[];
  composed?: { state: string; at: Date; to: unknown; subject: string | null }[];
};
/* The engine's execution state, in the history's words. */
const composeStatus = (state: string) => state === "SUCCEEDED" ? "executed" : state === "UNKNOWN_NEEDS_RECONCILE" ? "unknown" : state.startsWith("FAILED") ? "failed" : "sending";

/** The journal rows, under the tenant+user RLS transaction (the app role reads only its own rows). */
// The engine stores the client key behind its own prefix ("p:<proposal>:c:vnext:send:<draftId>"); matching only a bare
// "vnext:send:" prefix left every compose send out of the history.
const pgRows = (user: AuthenticatedUser): Promise<Rows> => withTenantTransaction(user, async ({ client }) => ({
  actions: (await client.query("SELECT kind, action, situation_key, created_at FROM vnext_user_actions ORDER BY created_at DESC LIMIT 200")).rows,
  sends: (await client.query("SELECT status, reason, anchor_event_id, situation_key, updated_at FROM vnext_send_decisions ORDER BY updated_at DESC LIMIT 100")).rows,
  composed: (await client.query(`SELECT se.state, COALESCE(se.completed_at, se.created_at) AS at, cp.params->'to' AS to, cp.params->>'subject' AS subject
      FROM action_executions se
      JOIN action_executions ce ON ce.tenant_id = se.tenant_id AND ce.user_id = se.user_id AND ce.action_type = 'COMPOSE_DRAFT'
        AND ce.state = 'SUCCEEDED' AND ce.google_resource_ref->>'draftId' = substring(se.idempotency_key from ':c:vnext:send:(.+)$')
      JOIN action_proposals cp ON cp.tenant_id = ce.tenant_id AND cp.id = ce.proposal_id AND cp.user_id = se.user_id
      WHERE se.user_id = current_setting('app.user_id', true) AND se.action_type = 'SEND_EMAIL' AND se.idempotency_key LIKE '%:c:vnext:send:%'
      ORDER BY se.created_at DESC LIMIT 100`)).rows,
}));

const rows_composed = (c: Rows["composed"]) => c ?? [];

/** GET /api/vnext/history. Not durable (shadow state): an empty list that says so. */
export async function readHistory(user: AuthenticatedUser, loaded: UserSystem, rows: (u: AuthenticatedUser) => Promise<Rows> = pgRows): Promise<ApiResult> {
  if (!loaded.durable) return { status: 200, body: { durable: false, history: [] } };
  const { actions, sends, composed } = await rows(user);
  const ids = loaded.durable.ids, sys = loaded.sys;
  const about = (key: string) => {
    const evt = ids.toMemory.get(key);
    if (!evt) return { situationId: null, title: "(no longer in your mailbox)", who: "" };
    let e; try { e = sys.log.get(evt); } catch { return { situationId: null, title: "(no longer in your mailbox)", who: "" }; }
    return { situationId: sys.correlator.situationOf(evt) ?? null, title: maskTitle(e.meta?.title ?? ""), who: String(e.meta?.author ?? "") };
  };
  const history: HistoryEntry[] = [
    ...actions.map((a) => ({ at: new Date(a.created_at).toISOString(), kind: a.kind as "decision" | "correction", action: a.action, ...about(a.situation_key) })),
    ...sends.map((s) => ({ at: new Date(s.updated_at).toISOString(), kind: "send" as const, action: "reply", status: s.status, reason: s.reason, ...about(s.anchor_event_id) })),
    ...(rows_composed(composed)).map((c) => ({ at: new Date(c.at).toISOString(), kind: "compose" as const, action: "new_email", status: composeStatus(c.state), situationId: null, title: maskTitle(c.subject ?? ""), who: Array.isArray(c.to) ? (c.to as unknown[]).map(String).join(", ") : "" })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  return { status: 200, body: { durable: true, history } };
}
