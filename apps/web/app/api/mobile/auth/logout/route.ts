/**
 * POST /api/mobile/auth/logout — revoke the calling mobile session server-side.
 * Idempotent: an unknown or already-revoked token still answers 200, so the
 * phone can always finish its own sign-out. Google tokens in the vault are
 * untouched — signing out of the app is not disconnecting the mailbox.
 */
import { NextResponse } from "next/server";
import { mobileAuthEnabled } from "@/server/google/mobileOAuth";
import { getMobileSessions } from "@/server/identity/mobileSessions";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!mobileAuthEnabled()) return NextResponse.json({ error: "Not available" }, { status: 404 });
  const denied = rejectCrossOrigin(request);
  if (denied) return denied;
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (token) await (await getMobileSessions()).revoke(token);
  return NextResponse.json({ ok: true });
}
