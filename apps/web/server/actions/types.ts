/**
 * THE closed typed action vocabulary. Nothing outside this union can ever be
 * executed: parsing is schema-driven (zod, `.strict()`), so an unknown action
 * name, an unknown parameter, or a missing required field fails closed before
 * any policy or Google code runs.
 *
 * Deliberately absent, and never to be added: any permanent-deletion action.
 * Gmail's destructive `messages.delete` has no contract here and no adapter
 * method — Trash (reversible) is the only removal concept in the system.
 *
 * The model never produces one of these directly: it returns descriptive
 * semantics, deterministic code picks the action type. See policy.ts.
 */
import { z } from "zod";

export const ACTION_TYPES = [
  // Gmail — reads
  "READ_MESSAGE",
  "SEARCH_MESSAGES",
  // Gmail — reversible mutations
  "APPLY_LABEL",
  "REMOVE_LABEL",
  "ARCHIVE_MESSAGE",
  // Exists solely as ARCHIVE_MESSAGE's exact inverse (INBOX back on, Xaviour
  // label off). Same scope, same reversible family — never a new capability.
  "UNARCHIVE_MESSAGE",
  "MARK_READ",
  "MARK_UNREAD",
  // Gmail — content
  "CREATE_DRAFT",
  "COMPOSE_DRAFT",
  "SEND_EMAIL",
  // Gmail — removal (reversible only)
  "TRASH_MESSAGE",
  "RESTORE_MESSAGE",
  // Calendar
  "READ_CALENDAR",
  "CHECK_FREE_BUSY",
  "CREATE_CALENDAR_EVENT",
  "UPDATE_CALENDAR_EVENT",
  "CANCEL_CALENDAR_EVENT",
] as const;

export type ActionType = (typeof ACTION_TYPES)[number];

/** Gmail message id list shared by the batch mutations (bounded, deduped upstream). */
const MessageIds = z.array(z.string().min(1).max(64)).min(1).max(100);
/** Xaviour-owned label namespace: the engine never touches arbitrary user labels. */
const XaviourLabel = z.string().regex(/^Xaviour\/[A-Za-z0-9/-]{1,40}$/, "labels must live under Xaviour/");
const EmailAddress = z.string().email().max(254);

/**
 * Per-action parameter schemas. `.strict()` everywhere: an injected extra key
 * (e.g. `bcc`, `accountId`, `tenantId`) is a parse error, not silently ignored.
 */
export const ACTION_SCHEMAS = {
  READ_MESSAGE: z.object({ messageId: z.string().min(1).max(64) }).strict(),
  SEARCH_MESSAGES: z.object({ query: z.string().min(1).max(512), limit: z.number().int().min(1).max(100).default(25) }).strict(),

  APPLY_LABEL: z.object({ messageIds: MessageIds, label: XaviourLabel }).strict(),
  REMOVE_LABEL: z.object({ messageIds: MessageIds, label: XaviourLabel }).strict(),
  ARCHIVE_MESSAGE: z.object({ messageIds: MessageIds, label: XaviourLabel.optional() }).strict(),
  UNARCHIVE_MESSAGE: z.object({ messageIds: MessageIds, label: XaviourLabel }).strict(),
  MARK_READ: z.object({ messageIds: MessageIds }).strict(),
  MARK_UNREAD: z.object({ messageIds: MessageIds }).strict(),

  // Recipients are NOT free-form: `to`/`cc` must resolve to participants of the
  // referenced thread (draftRecipients.ts). No `bcc` field exists in Phase 3.
  CREATE_DRAFT: z.object({
    threadId: z.string().min(1).max(64),
    inReplyToMessageId: z.string().min(1).max(64),
    to: z.array(EmailAddress).min(1).max(10),
    cc: z.array(EmailAddress).max(10).default([]),
    subject: z.string().max(300),
    body: z.string().max(20_000),
  }).strict(),

  // Manual "new email" composed by the USER in the composer — a deliberately
  // SEPARATE policy path from CREATE_DRAFT: recipients are user-typed, not
  // thread-derived, so thread binding does not apply. Marked `humanOnly` in
  // the policy table, which keeps Xaviour's own automation paths out of
  // free-form recipients; what stops anything LEAVING the mailbox is the
  // explicit confirmation record, not that label.
  COMPOSE_DRAFT: z.object({
    to: z.array(EmailAddress).min(1).max(10),
    cc: z.array(EmailAddress).max(10).default([]),
    subject: z.string().min(1).max(300),
    body: z.string().max(20_000),
  }).strict(),

  // Sends an EXISTING Gmail draft (identified server-side; content and
  // recipients are whatever the draft in the mailbox holds — never a client
  // payload). threadId binds the draft to the thread the caller believes it
  // belongs to; a mismatch refuses the send.
  SEND_EMAIL: z.object({
    draftId: z.string().min(1).max(64),
    threadId: z.string().min(1).max(64),
    // The draft's Gmail MESSAGE id as observed in the confirmation preview.
    // Gmail rotates it whenever the draft is edited, so it acts as an etag:
    // the send is refused if the draft changed after the user reviewed it.
    messageId: z.string().min(1).max(64).optional(),
  }).strict(),

  TRASH_MESSAGE: z.object({ messageIds: MessageIds }).strict(),
  RESTORE_MESSAGE: z.object({ messageIds: MessageIds }).strict(),

  READ_CALENDAR: z.object({ timeMin: z.string().datetime(), timeMax: z.string().datetime() }).strict(),
  CHECK_FREE_BUSY: z.object({ timeMin: z.string().datetime(), timeMax: z.string().datetime() }).strict(),
  CREATE_CALENDAR_EVENT: z.object({
    summary: z.string().min(1).max(300),
    start: z.string().datetime(),
    end: z.string().datetime(),
    attendees: z.array(EmailAddress).max(50).default([]),
  }).strict(),
  UPDATE_CALENDAR_EVENT: z.object({
    eventId: z.string().min(1).max(128),
    summary: z.string().min(1).max(300).optional(),
    start: z.string().datetime().optional(),
    end: z.string().datetime().optional(),
  }).strict(),
  CANCEL_CALENDAR_EVENT: z.object({ eventId: z.string().min(1).max(128) }).strict(),
} as const satisfies Record<ActionType, z.ZodTypeAny>;

export type ActionParams<T extends ActionType> = z.infer<(typeof ACTION_SCHEMAS)[T]>;

/** A parsed, normalized action — the only shape the engine will act on. */
export interface TypedAction<T extends ActionType = ActionType> {
  type: T;
  params: ActionParams<T>;
}

export type ParseResult =
  | { ok: true; action: TypedAction }
  | { ok: false; error: "unknown_action" | "invalid_params"; detail: string };

/**
 * Parse an untrusted {type, params} pair. This is the ONLY door into the
 * vocabulary — used for browser payloads and for anything derived from model
 * output. Unknown type → unknown_action; bad/extra fields → invalid_params.
 */
export function parseAction(input: unknown): ParseResult {
  const outer = z.object({ type: z.string(), params: z.unknown() }).safeParse(input);
  if (!outer.success) return { ok: false, error: "invalid_params", detail: "expected {type, params}" };

  const type = outer.data.type as ActionType;
  if (!(ACTION_TYPES as readonly string[]).includes(type)) {
    return { ok: false, error: "unknown_action", detail: `"${outer.data.type}" is not a Xaviour action` };
  }
  const parsed = ACTION_SCHEMAS[type].safeParse(outer.data.params ?? {});
  if (!parsed.success) {
    return { ok: false, error: "invalid_params", detail: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  }
  return { ok: true, action: { type, params: parsed.data } as TypedAction };
}

/** Resource class a given action addresses — recorded on the proposal. */
export function resourceTypeOf(type: ActionType): "gmail_message" | "gmail_thread" | "calendar_event" | "none" {
  switch (type) {
    case "READ_MESSAGE": case "APPLY_LABEL": case "REMOVE_LABEL": case "ARCHIVE_MESSAGE": case "UNARCHIVE_MESSAGE":
    case "MARK_READ": case "MARK_UNREAD": case "TRASH_MESSAGE": case "RESTORE_MESSAGE":
      return "gmail_message";
    case "CREATE_DRAFT": case "COMPOSE_DRAFT": case "SEND_EMAIL":
      return "gmail_thread";
    case "CREATE_CALENDAR_EVENT": case "UPDATE_CALENDAR_EVENT": case "CANCEL_CALENDAR_EVENT":
      return "calendar_event";
    default:
      return "none";
  }
}

/** Google object references an action touches — persisted for audit/ownership. */
export function resourceRefsOf(action: TypedAction): string[] {
  const p = action.params as Record<string, unknown>;
  if (Array.isArray(p.messageIds)) return p.messageIds as string[];
  // threadId first: SEND_EMAIL carries BOTH a threadId and a revision
  // `messageId`, and the ledger has always identified it by the thread. The
  // draft/message ids are recorded separately on the execution's googleRef.
  if (typeof p.threadId === "string") return [p.threadId];
  if (typeof p.messageId === "string") return [p.messageId];
  if (typeof p.eventId === "string") return [p.eventId];
  return [];
}
