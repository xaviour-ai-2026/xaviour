/**
 * Browser-side helpers for the typed action pipeline (/api/actions/*).
 * These wrap fetch only — every decision (policy, confirmation, idempotency,
 * recipients) is made server-side; the browser passes ids and typed params.
 */

export interface DraftPreview {
  draftId: string;
  /** Gmail message id of the draft AS PREVIEWED — the send's revision etag. */
  messageId: string;
  threadId: string;
  to: string[];
  cc: string[];
  subject: string;
  snippet: string;
}

export type SendOutcome =
  | { status: "sent"; executionId: string }
  | { status: "uncertain"; reason: string } // UNKNOWN_NEEDS_RECONCILE — never shown as Sent
  | { status: "failed"; reason: string };

async function post<T>(url: string, body?: unknown): Promise<{ ok: boolean; status: number; data: T }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { ok: res.ok, status: res.status, data: (await res.json().catch(() => ({}))) as T };
}

/** Save a MANUAL compose as a Gmail draft. Returns the draft's Gmail ids. */
export async function saveComposeDraft(input: {
  to: string[];
  cc: string[];
  subject: string;
  body: string;
}): Promise<{ draftId: string; threadId: string } | { error: string }> {
  const proposed = await post<{ proposalId?: string; error?: string; reason?: string }>(
    "/api/actions/propose",
    { origin: "user", action: { type: "COMPOSE_DRAFT", params: input } },
  );
  if (!proposed.ok || !proposed.data.proposalId) {
    return { error: proposed.data.reason ?? proposed.data.error ?? "Could not save the draft." };
  }
  const exec = await post<{
    status?: string;
    reason?: string;
    executedIds?: string[];
    googleRef?: { draftId?: string; threadId?: string } | null;
  }>(`/api/actions/${proposed.data.proposalId}/execute`, { draftBody: input.body });
  // already_executed = an idempotent replay of a save that DID succeed.
  if (!exec.ok || (exec.data.status !== "executed" && exec.data.status !== "already_executed")) {
    return { error: exec.data.reason ?? "Could not save the draft." };
  }
  const draftId = exec.data.googleRef?.draftId ?? exec.data.executedIds?.[0];
  if (!draftId) return { error: "Draft saved but its id was not returned." };
  return { draftId, threadId: exec.data.googleRef?.threadId ?? "" };
}

/** Save a reply draft — recipients derived server-side from the thread. */
export async function saveReplyDraft(input: {
  threadId: string;
  inReplyToMessageId: string;
  subject: string;
  body: string;
}): Promise<{ draftId: string; threadId: string } | { error: string }> {
  const res = await post<{ draftId?: string; threadId?: string; error?: string; reason?: string }>(
    "/api/actions/reply-draft",
    input,
  );
  if (!res.ok || !res.data.draftId) {
    return { error: res.data.reason ?? res.data.error ?? "Could not save the draft." };
  }
  return { draftId: res.data.draftId, threadId: res.data.threadId ?? input.threadId };
}

/** The server-authoritative view of a draft, for the send confirmation. */
export async function fetchDraftPreview(draftId: string): Promise<DraftPreview | null> {
  const res = await fetch(`/api/actions/draft-preview?draftId=${encodeURIComponent(draftId)}`);
  if (!res.ok) return null;
  const data = (await res.json()) as { draft?: DraftPreview };
  return data.draft ?? null;
}

/**
 * Send an existing draft: propose SEND_EMAIL → record the explicit
 * confirmation → execute. Call this ONLY after the user pressed "Send email"
 * in the confirmation dialog. Retries replay the same idempotency slot.
 */
export async function sendDraft(draftId: string, threadId: string, messageId?: string): Promise<SendOutcome> {
  const proposed = await post<{ proposalId?: string; reason?: string; error?: string }>(
    "/api/actions/propose",
    {
      origin: "user",
      action: {
        type: "SEND_EMAIL",
        // messageId pins the send to the exact draft revision the user saw
        // in the confirmation dialog (server refuses if it changed since).
        params: { draftId, threadId, ...(messageId ? { messageId } : {}) },
      },
    },
  );
  if (!proposed.ok || !proposed.data.proposalId) {
    return { status: "failed", reason: proposed.data.reason ?? proposed.data.error ?? "Send was refused." };
  }
  const confirmed = await post<{ ok?: boolean; reason?: string }>(
    `/api/actions/${proposed.data.proposalId}/confirm`,
  );
  if (!confirmed.ok) return { status: "failed", reason: confirmed.data.reason ?? "Confirmation failed." };

  const exec = await post<{ status?: string; executionId?: string; reason?: string }>(
    `/api/actions/${proposed.data.proposalId}/execute`,
  );
  if (exec.ok && (exec.data.status === "executed" || exec.data.status === "already_executed")) {
    return { status: "sent", executionId: exec.data.executionId ?? "" };
  }
  if (exec.status === 202 || exec.data.status === "needs_reconcile") {
    return {
      status: "uncertain",
      reason: "The send reached Google but its outcome is unconfirmed. Check Sent in Gmail before retrying.",
    };
  }
  return { status: "failed", reason: exec.data.reason ?? "The email was not sent." };
}
