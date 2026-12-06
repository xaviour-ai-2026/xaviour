/**
 * Save a reply as a REAL Gmail draft through the typed action engine (CREATE_DRAFT).
 *
 * One implementation shared by the web route (POST /api/actions/reply-draft) and the mobile
 * Situation actions, so recipient protection lives in exactly one place: recipients are derived
 * SERVER-SIDE from the thread's trusted headers — the anchor message's sender, or, when replying
 * to yourself, the people you wrote to (participants only). A caller can never name a recipient.
 * The engine then owns policy, idempotency, audit and the draft-body hash check.
 */
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountContext } from "../google/accountContext";
import { fetchThreadHeaders } from "../google/gmail";
import { threadParticipants } from "./draftRecipients";
import { execute, propose } from "./engine";

export interface ReplyDraftInput {
  threadId: string;
  inReplyToMessageId: string;
  /** Used as given (web). `derive` = "Re: <anchor subject>" from the trusted headers (mobile). */
  subject: string | { derive: true };
  body: string;
}

export type ReplyDraftResult =
  | { ok: true; proposalId: string; executionId: string; draftId: string; threadId: string; to: string[] }
  | { ok: false; status: 202 | 404 | 409; error: string; reason?: string };

const REPLY_PREFIX = /^(re|aw|sv|rv|antw)\s*:/i;

export async function saveReplyDraft(
  user: AuthenticatedUser,
  ctx: GoogleAccountContext,
  input: ReplyDraftInput,
  idempotencyKey?: string,
): Promise<ReplyDraftResult> {
  const headers = await fetchThreadHeaders(ctx, input.threadId).catch(() => []);
  const anchor = headers.find((m) => m.id === input.inReplyToMessageId);
  if (!anchor) return { ok: false, status: 404, error: "Message not found in that thread." };
  const self = ctx.account.email.toLowerCase();
  const participants = threadParticipants(headers, ctx.account.email);
  const to =
    anchor.from.email && anchor.from.email !== self
      ? [anchor.from.email]
      : anchor.to.filter((a) => participants.has(a) && a !== self).slice(0, 10);
  if (to.length === 0) return { ok: false, status: 409, error: "No recipient could be derived from the thread." };

  const subject = typeof input.subject === "string"
    ? input.subject
    : anchor.subject && !REPLY_PREFIX.test(anchor.subject) ? `Re: ${anchor.subject}` : anchor.subject ?? "";
  const proposed = await propose(user, ctx.account.id, {
    action: {
      type: "CREATE_DRAFT",
      params: { threadId: input.threadId, inReplyToMessageId: input.inReplyToMessageId, to, cc: [], subject: subject.slice(0, 300), body: input.body },
    },
    origin: "user", // the user pressed Save — content provenance is in the ledger evidence
  });
  if (!proposed.ok) return { ok: false, status: 409, error: proposed.outcome, reason: proposed.reason };

  const result = await execute(user, proposed.proposal.id, { clientBody: input.body, idempotencyKey });
  if (!result.ok || result.status !== "executed") {
    const reason = "reason" in result ? result.reason : "Draft could not be saved.";
    return { ok: false, status: !result.ok && result.status === "needs_reconcile" ? 202 : 409, error: "draft_failed", reason };
  }
  const ref = result.execution.googleResourceRef as { draftId?: string; threadId?: string } | null;
  return {
    ok: true,
    proposalId: proposed.proposal.id,
    executionId: result.execution.id,
    draftId: ref?.draftId ?? result.executedIds[0] ?? "",
    threadId: ref?.threadId ?? input.threadId,
    to,
  };
}
