/**
 * POST /api/actions/reply-draft — save a reply as a REAL Gmail draft through
 * the typed action pipeline (CREATE_DRAFT), with recipients derived
 * SERVER-SIDE from the thread's trusted headers. The browser contributes only
 * {threadId, inReplyToMessageId, subject?, body}; it can never name a
 * recipient here, so the Phase 3 thread-binding protections hold unchanged
 * for AI-prepared and user-edited reply content alike. The derivation itself
 * lives in server/actions/replyDraft.ts, shared with the mobile Situation actions.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import { saveReplyDraft } from "@/server/actions/replyDraft";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";
import { withRequestLocale } from "@/server/i18n/context";

async function handlePOST(request: Request) {
  const denied = rejectCrossOrigin(request); // same-origin guard: refuse cross-site POSTs before any work
  if (denied) return denied;
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });
  const ctx = await resolveDefaultAccountContext(user);
  if (!ctx) return NextResponse.json({ error: "Not connected", reconnectRequired: true }, { status: 409 });

  let body: { threadId?: string; inReplyToMessageId?: string; subject?: string; body?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  }
  const { threadId, inReplyToMessageId } = body;
  if (
    typeof threadId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(threadId) ||
    typeof inReplyToMessageId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(inReplyToMessageId) ||
    typeof body.body !== "string" || body.body.length === 0 || body.body.length > 20_000
  ) {
    return NextResponse.json({ error: "Invalid reply payload." }, { status: 400 });
  }

  // Recipient derivation is server-authoritative and shared with the mobile actions (server/actions/replyDraft.ts).
  const subject = typeof body.subject === "string" && body.subject.length <= 300 ? body.subject : "";
  const saved = await saveReplyDraft(user, ctx, { threadId, inReplyToMessageId, subject, body: body.body });
  if (!saved.ok) {
    return NextResponse.json(saved.reason === undefined ? { error: saved.error } : { error: saved.error, reason: saved.reason }, { status: saved.status });
  }
  return NextResponse.json({
    proposalId: saved.proposalId,
    executionId: saved.executionId,
    draftId: saved.draftId,
    threadId: saved.threadId,
  });
}

/** Runs the handler in the user's resolved language (server/i18n/context.ts): replies, moments and drafts follow it. */
export async function POST(request: Request) {
  return withRequestLocale(request, await resolveUser(request).catch(() => null), () => handlePOST(request));
}
