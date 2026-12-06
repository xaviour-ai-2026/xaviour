/**
 * The closed Gmail adapter: the ONLY translation from a typed action into a
 * Google call. There is deliberately no generic `modify(paramsFromModel)`
 * entry point — each action maps to a fixed, hand-written call shape, so no
 * model-produced string can select a Gmail operation or its parameters.
 *
 * Every mutation re-validates preconditions against LIVE Gmail metadata first:
 * a message that moved since the proposal was made is skipped, not mutated,
 * and a message id that is not in THIS account's mailbox simply does not
 * resolve (that is the resource-ownership binding).
 *
 * Deletion has no case here and no Gmail endpoint is referenced for it.
 */
import {
  batchModifyLabels, trashMessage, untrashMessage,
  createDraft,
  ensureLabel,
  fetchMetadataBatch,
  fetchThreadHeaders,
  findLabelId,
  getDraft,
  sendDraft,
} from "../google/gmail";
import type { GoogleAccountContext } from "../google/accountContext";
import { performCalendarCreate } from "./calendarAdapter";
import { devFault, devScope } from "./devFault";
import { buildDraftRaw, threadParticipants, validateManualRecipients, validateRecipients } from "./draftRecipients";
import type { ActionParams, TypedAction } from "./types";

export interface AdapterResult {
  executedIds: string[];
  skipped: { id: string; reason: string }[];
  googleRef: Record<string, unknown>;
  /** The exact action that reverses this one, when it is reversible. */
  inverse: TypedAction | null;
}

export class ResourceRejected extends Error {
  readonly kind: "INVALID_RESOURCE" | "STALE_RESOURCE";
  constructor(kind: "INVALID_RESOURCE" | "STALE_RESOURCE", message: string) {
    super(message);
    this.name = "ResourceRejected";
    this.kind = kind;
  }
}

const BATCH = 50; // Gmail batchModify limit

/** Split requested ids into live metadata and not-in-this-mailbox rejects. */
/** Why a Restore could not bring a message back: Gmail no longer has it. Tidy shows these as not restored. */
export const GONE_FROM_TRASH = "no longer in Gmail (Trash is emptied after 30 days)";

async function loadPreconditions(ctx: GoogleAccountContext, ids: string[]) {
  const metas = await fetchMetadataBatch(ctx, ids, "");
  const found = new Map(metas.map((m) => [m.id, m]));
  const missing = ids.filter((id) => !found.has(id));
  return { found, missing };
}

async function modifyInChunks(
  ctx: GoogleAccountContext,
  ids: string[],
  add: string[],
  remove: string[],
): Promise<void> {
  for (let i = 0; i < ids.length; i += BATCH) {
    await batchModifyLabels(ctx, ids.slice(i, i + BATCH), add, remove);
  }
}

/**
 * Perform one typed Gmail action. Read-only actions are handled by the
 * pipeline's own readers, so this covers exactly the mutating vocabulary that
 * Phase 3 executes; anything else reaching here is a programming error and
 * throws rather than guessing.
 */
export async function performGmailAction(
  ctx: GoogleAccountContext,
  action: TypedAction,
  opts: {
    selfEmail: string;
    /**
     * Called immediately BEFORE the first state-changing Google call, and only
     * then. It is how the engine tells "failed with no external effect" (safe
     * to retry) apart from "outcome unknown" (must never blindly repeat).
     */
    onMutationStart?: () => void;
    /** Proposal id: seeds the client-chosen Calendar event id (one proposal → one event). */
    eventKey?: string;
  },
): Promise<AdapterResult> {
  // The one non-Gmail action is dispatched to its own closed adapter first, so
  // the Gmail capability check below stays exactly what it says.
  if (action.type === "CREATE_CALENDAR_EVENT") {
    if (!opts.eventKey) throw new Error("CREATE_CALENDAR_EVENT needs the proposal id as its event key.");
    return performCalendarCreate(ctx, action.params as ActionParams<"CREATE_CALENDAR_EVENT">, { selfEmail: opts.selfEmail, eventKey: opts.eventKey, onMutationStart: opts.onMutationStart });
  }
  ctx.requireCapability("gmail");

  switch (action.type) {
    case "APPLY_LABEL":
    case "REMOVE_LABEL": {
      const p = action.params as ActionParams<"APPLY_LABEL">;
      const { found, missing } = await loadPreconditions(ctx, p.messageIds);
      // ensureLabel can CREATE a label at Google, so the mutation boundary
      // opens here — a failure after this point has an unknown outcome.
      opts.onMutationStart?.();
      const labelId = await ensureLabel(ctx, p.label);
      const apply = action.type === "APPLY_LABEL";
      const executed: string[] = [];
      const skipped = missing.map((id) => ({ id, reason: "not found in this mailbox" }));
      for (const [id, meta] of found) {
        const has = (meta.labelIds ?? []).includes(labelId);
        // Already in the target state → skip (no redundant write, honest audit).
        if (has === apply) skipped.push({ id, reason: apply ? "label already applied" : "label not present" });
        else executed.push(id);
      }
      if (executed.length > 0) {
        opts.onMutationStart?.();
        await modifyInChunks(ctx, executed, apply ? [labelId] : [], apply ? [] : [labelId]);
      }
      return {
        executedIds: executed,
        skipped,
        googleRef: { labelId, label: p.label },
        inverse: executed.length > 0
          ? { type: apply ? "REMOVE_LABEL" : "APPLY_LABEL", params: { messageIds: executed, label: p.label } } as TypedAction
          : null,
      };
    }

    case "ARCHIVE_MESSAGE": {
      const p = action.params as ActionParams<"ARCHIVE_MESSAGE">;
      const label = p.label ?? "Xaviour/Reference";
      const { found, missing } = await loadPreconditions(ctx, p.messageIds);
      opts.onMutationStart?.(); // ensureLabel may create a label at Google
      const labelId = await ensureLabel(ctx, label);
      const executed: string[] = [];
      const skipped = missing.map((id) => ({ id, reason: "not found in this mailbox" }));
      // Development only (devFault.ts): a test run moves only messages carrying its scope label; unknown label = none.
      const scope = devScope().label;
      const scopeId = scope ? ((await findLabelId(ctx, scope)) ?? "\u0000none") : null;
      for (const [id, meta] of found) {
        if (scopeId && !meta.labelIds.includes(scopeId)) skipped.push({ id, reason: "outside the authorised test scope" });
        else if (!meta.inInbox) skipped.push({ id, reason: "already archived (stale precondition)" });
        else executed.push(id);
      }
      if (executed.length > 0) {
        opts.onMutationStart?.();
        await modifyInChunks(ctx, executed, [labelId], ["INBOX"]);
      }
      return {
        executedIds: executed,
        skipped,
        googleRef: { labelId, label },
        // Undo restores the exact prior state: back to INBOX, Xaviour label off.
        inverse: executed.length > 0
          ? { type: "UNARCHIVE_MESSAGE", params: { messageIds: executed, label } } as TypedAction
          : null,
      };
    }

    case "UNARCHIVE_MESSAGE": {
      const p = action.params as ActionParams<"UNARCHIVE_MESSAGE">;
      const { found, missing } = await loadPreconditions(ctx, p.messageIds);
      opts.onMutationStart?.(); // ensureLabel may create a label at Google
      const labelId = await ensureLabel(ctx, p.label);
      const executed: string[] = [];
      const skipped = missing.map((id) => ({ id, reason: "not found in this mailbox" }));
      for (const [id, meta] of found) {
        if (meta.inInbox) skipped.push({ id, reason: "already in inbox (stale precondition)" });
        else executed.push(id);
      }
      if (executed.length > 0) {
        opts.onMutationStart?.();
        await modifyInChunks(ctx, executed, ["INBOX"], [labelId]);
      }
      return {
        executedIds: executed,
        skipped,
        googleRef: { labelId, label: p.label },
        inverse: executed.length > 0
          ? { type: "ARCHIVE_MESSAGE", params: { messageIds: executed, label: p.label } } as TypedAction
          : null,
      };
    }

    // Release 111: Tidy's "Move to Trash". Only mail still in the inbox moves (the same precondition as archiving), one
    // documented Gmail call per message. A message that has vanished (404) is skipped; any other Gmail error stops the
    // batch and is thrown AFTER the mutation boundary, so the engine records the outcome as unknown and reconcile
    // settles it from Gmail's own labels: what did reach Trash is counted and stays inside Undo, never "skipped".
    case "TRASH_MESSAGE": {
      const p = action.params as ActionParams<"TRASH_MESSAGE">;
      const { found, missing } = await loadPreconditions(ctx, p.messageIds);
      const executed: string[] = [];
      const skipped = missing.map((id) => ({ id, reason: "not found in this mailbox" }));
      const scope = devScope().label;
      const scopeId = scope ? ((await findLabelId(ctx, scope)) ?? "\u0000none") : null;
      const todo: string[] = [];
      for (const [id, meta] of found) {
        if (scopeId && !meta.labelIds.includes(scopeId)) skipped.push({ id, reason: "outside the authorised test scope" });
        else if (meta.labelIds.includes("TRASH")) skipped.push({ id, reason: "already in Trash (stale precondition)" });
        else if (!meta.inInbox) skipped.push({ id, reason: "no longer in the inbox (stale precondition)" });
        else todo.push(id);
      }
      if (todo.length > 0) opts.onMutationStart?.();
      for (const id of todo) {
        try { await trashMessage(ctx, id); executed.push(id); }
        catch (e) { if ((e as { status?: number }).status === 404) skipped.push({ id, reason: "not found in this mailbox" }); else throw e; }
      }
      return {
        executedIds: executed,
        skipped,
        googleRef: { label: "TRASH" },
        // Undo brings exactly these back to the inbox, while Gmail still holds them.
        inverse: executed.length > 0 ? { type: "RESTORE_MESSAGE", params: { messageIds: executed } } as TypedAction : null,
      };
    }

    // The inverse. It converges from any half-done state: a message still in Trash is taken out, and one that is out
    // of Trash but not back in the inbox (an earlier attempt died between the two calls) gets its inbox label, so a
    // retried Undo never strands mail in "All Mail". A message Gmail has since deleted (Trash is emptied after 30
    // days) is reported as such and never counted as restored.
    case "RESTORE_MESSAGE": {
      const p = action.params as ActionParams<"RESTORE_MESSAGE">;
      const { found, missing } = await loadPreconditions(ctx, p.messageIds);
      const skipped = missing.map((id) => ({ id, reason: GONE_FROM_TRASH }));
      const untrash: string[] = [], toInbox: string[] = [];
      for (const [id, meta] of found) {
        if (meta.labelIds.includes("TRASH")) untrash.push(id);
        else if (!meta.inInbox) toInbox.push(id);
        else skipped.push({ id, reason: "already back in the inbox (stale precondition)" });
      }
      if (untrash.length + toInbox.length > 0) opts.onMutationStart?.();
      const out: string[] = [];
      for (const id of untrash) {
        try { await untrashMessage(ctx, id); out.push(id); }
        catch (e) { if ((e as { status?: number }).status === 404) skipped.push({ id, reason: GONE_FROM_TRASH }); else throw e; }
      }
      const executed = [...out, ...toInbox];
      if (executed.length > 0) await modifyInChunks(ctx, executed, ["INBOX"], []);
      return {
        executedIds: executed,
        skipped,
        googleRef: { label: "TRASH" },
        inverse: executed.length > 0 ? { type: "TRASH_MESSAGE", params: { messageIds: executed } } as TypedAction : null,
      };
    }

    case "MARK_READ":
    case "MARK_UNREAD": {
      const p = action.params as ActionParams<"MARK_READ">;
      const { found, missing } = await loadPreconditions(ctx, p.messageIds);
      const makeUnread = action.type === "MARK_UNREAD";
      const executed: string[] = [];
      const skipped = missing.map((id) => ({ id, reason: "not found in this mailbox" }));
      for (const [id, meta] of found) {
        if (meta.unread === makeUnread) skipped.push({ id, reason: makeUnread ? "already unread" : "already read" });
        else executed.push(id);
      }
      if (executed.length > 0) {
        opts.onMutationStart?.();
        await modifyInChunks(ctx, executed, makeUnread ? ["UNREAD"] : [], makeUnread ? [] : ["UNREAD"]);
      }
      return {
        executedIds: executed,
        skipped,
        googleRef: {},
        inverse: executed.length > 0
          ? { type: makeUnread ? "MARK_READ" : "MARK_UNREAD", params: { messageIds: executed } } as TypedAction
          : null,
      };
    }

    case "CREATE_DRAFT": {
      const p = action.params as ActionParams<"CREATE_DRAFT">;
      // 1) The thread must exist IN THIS MAILBOX — ownership binding.
      const headers = await fetchThreadHeaders(ctx, p.threadId).catch(() => []);
      if (headers.length === 0) {
        throw new ResourceRejected("INVALID_RESOURCE", "Thread not found in this connected account.");
      }
      const anchor = headers.find((m) => m.id === p.inReplyToMessageId);
      if (!anchor) {
        throw new ResourceRejected("INVALID_RESOURCE", "Reply target is not part of that thread.");
      }
      // 2) Recipients must be thread participants — bodies never contribute.
      const participants = threadParticipants(headers, opts.selfEmail);
      const check = validateRecipients({ to: p.to, cc: p.cc ?? [] }, participants, opts.selfEmail);
      if (!check.ok) {
        throw new ResourceRejected(
          "INVALID_RESOURCE",
          `${check.reason}${check.rejected.length > 0 ? ` Rejected: ${check.rejected.length} address(es).` : ""}`,
        );
      }
      const raw = buildDraftRaw({
        from: opts.selfEmail,
        to: check.to,
        cc: check.cc,
        subject: p.subject || anchor.subject,
        body: p.body,
        inReplyTo: anchor.messageIdHeader,
        references: headers.map((m) => m.messageIdHeader).filter(Boolean),
      });
      opts.onMutationStart?.();
      const res = await createDraft(ctx, { threadId: p.threadId, raw });
      return {
        executedIds: [res.draftId],
        skipped: [],
        // Recipient COUNTS only — addresses are PII and stay out of the ledger.
        googleRef: { draftId: res.draftId, messageId: res.messageId, threadId: p.threadId, toCount: check.to.length, ccCount: check.cc.length },
        inverse: null, // a draft is local to the mailbox; nothing to reverse
      };
    }

    case "COMPOSE_DRAFT": {
      // Manual compose: user-typed recipients, NO thread binding (deliberate,
      // documented policy split from CREATE_DRAFT — the engine additionally
      // refuses this action for any non-user origin).
      const p = action.params as ActionParams<"COMPOSE_DRAFT">;
      const check = validateManualRecipients({ to: p.to, cc: p.cc ?? [] });
      if (!check.ok) {
        throw new ResourceRejected("INVALID_RESOURCE", check.reason ?? "Invalid recipients.");
      }
      const raw = buildDraftRaw({
        from: opts.selfEmail,
        to: check.to,
        cc: check.cc,
        subject: p.subject,
        body: p.body,
        inReplyTo: "", // new email — no threading headers
        references: [],
      });
      opts.onMutationStart?.();
      const res = await createDraft(ctx, { raw });
      return {
        executedIds: [res.draftId],
        skipped: [],
        // Recipient COUNTS only — addresses are PII and stay out of the ledger.
        googleRef: { draftId: res.draftId, messageId: res.messageId, threadId: res.threadId, toCount: check.to.length, ccCount: check.cc.length },
        inverse: null, // a draft is local to the mailbox; nothing to reverse
      };
    }

    case "SEND_EMAIL": {
      // Content and recipients are whatever the draft holds AT GOOGLE — the
      // client contributes only ids, and only after the engine consumed an
      // explicit confirmation record for exactly this proposal.
      const p = action.params as ActionParams<"SEND_EMAIL">;
      const draft = await getDraft(ctx, p.draftId);
      if (!draft) {
        throw new ResourceRejected("INVALID_RESOURCE", "Draft not found in this connected account.");
      }
      if (draft.threadId !== p.threadId) {
        // The draft moved (or the caller named the wrong thread) since the
        // proposal was made — refuse rather than send something unexpected.
        throw new ResourceRejected("STALE_RESOURCE", "Draft no longer belongs to the referenced thread.");
      }
      if (draft.to.length === 0) {
        throw new ResourceRejected("INVALID_RESOURCE", "Draft has no recipients.");
      }
      // Development only (devFault.ts): a test run sends only to its authorised recipients.
      const allowed = devScope().recipients;
      if (allowed && [...draft.to, ...draft.cc].some((r) => !allowed.has(r.toLowerCase()))) {
        throw new ResourceRejected("INVALID_RESOURCE", "Recipient outside the authorised test scope.");
      }
      // Revision binding: Gmail rotates the draft's message id on every edit,
      // so a mismatch means the content changed AFTER the user reviewed it
      // (another tab, an autosave). Never send what was not confirmed.
      if (p.messageId && draft.messageId !== p.messageId) {
        throw new ResourceRejected("STALE_RESOURCE", "Draft changed since you reviewed it — review again.");
      }
      opts.onMutationStart?.();
      const sent = await sendDraft(ctx, p.draftId);
      // Development only (see devFault.ts): the email has left; pretend the answer was lost.
      if (devFault("send_outcome_lost")) throw new Error("dev fault: send outcome lost after Gmail accepted it");
      return {
        executedIds: [sent.messageId],
        skipped: [],
        googleRef: { draftId: p.draftId, messageId: sent.messageId, threadId: sent.threadId || draft.threadId, toCount: draft.to.length, ccCount: draft.cc.length },
        inverse: null, // sending is irreversible — no undo exists for it
      };
    }

    default:
      // TRASH / RESTORE / UPDATE / CANCEL_CALENDAR_EVENT / free-busy never reach
      // here: the policy table marks them non-executable and the engine refuses first.
      throw new Error(`No adapter for ${action.type}.`);
  }
}
