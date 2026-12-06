/**
 * GET /api/actions/draft-preview?draftId=… — the server-authoritative view of
 * one Gmail draft (recipients, subject, snippet) for the send-confirmation
 * dialog. What the user confirms is what the DRAFT holds at Google, never a
 * client-rendered copy. Session-gated; the account is resolved from the vault.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import { getDraft } from "@/server/google/gmail";
import { withRequestLocale } from "@/server/i18n/context";

async function handleGET(request: Request) {
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });

  const ctx = await resolveDefaultAccountContext(user);
  if (!ctx) return NextResponse.json({ error: "Not connected", reconnectRequired: true }, { status: 409 });

  const draftId = new URL(request.url).searchParams.get("draftId") ?? "";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(draftId)) {
    return NextResponse.json({ error: "Invalid draftId." }, { status: 400 });
  }
  const draft = await getDraft(ctx, draftId);
  if (!draft) return NextResponse.json({ error: "Draft not found." }, { status: 404 });
  return NextResponse.json({ draft });
}

/** Runs the handler in the user's resolved language (server/i18n/context.ts): replies, moments and drafts follow it. */
export async function GET(request: Request) {
  return withRequestLocale(request, await resolveUser(request).catch(() => null), () => handleGET(request));
}
