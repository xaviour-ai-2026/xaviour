/**
 * GET /api/mobile/auth/session — is this bearer still a live session?
 * Used by the phone on launch to restore sign-in without touching Google.
 * Returns identity metadata only; the connection state comes from /api/v1/world.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { mobileAuthEnabled } from "@/server/google/mobileOAuth";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (!mobileAuthEnabled()) return NextResponse.json({ error: "Not available" }, { status: 404 });
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });
  return NextResponse.json({ user: { id: user.userId }, sessionId: user.sessionId });
}
