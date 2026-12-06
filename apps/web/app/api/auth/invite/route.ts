/**
 * Invite exchange — LEGACY, development only.
 * GET /api/auth/invite?token=<signed invite> → verify, create tenant+user
 * rows (RLS-checked), set the signed session cookie, redirect to the app.
 * Invalid/expired tokens get one generic refusal — no oracle about why.
 *
 * RETIRED FROM PRODUCTION (CASA 1.1.2 / 2.1.1, 2026-09-03): production
 * admission is Google sign-in + the server-side allowlist only. A reusable,
 * multi-day bearer token carried in a URL is not an acceptable activation
 * code, so this route answers 404 in production exactly like dev-session.
 */
import { NextResponse, type NextRequest } from "next/server";
import { ensureIdentity } from "../../../../server/db";
import {
  PROD_SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  mintProdSessionCookie,
  verifyInviteToken,
} from "../../../../server/identity/prodSession";
import { ACCESS_COOKIE, mintAccessCookie } from "../../../../server/identity/accessGate";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<Response> {
  if (process.env.NODE_ENV === "production") {
    return NextResponse.json({ error: "Not available" }, { status: 404 });
  }
  const token = request.nextUrl.searchParams.get("token") ?? "";
  const invite = token ? await verifyInviteToken(token) : null;
  if (!invite) {
    return new Response("This invite link is not valid. Ask for a fresh one.", { status: 403 });
  }
  const user = { tenantId: invite.tid, userId: invite.uid, sessionId: invite.jti };
  await ensureIdentity(user);
  // Behind the ALB, request.url carries the task's internal hostname — the
  // canonical base is configuration, never inferred from the request.
  const base = process.env.XAVIOUR_APP_BASE_URL ?? request.url;
  const response = NextResponse.redirect(new URL("/", base));
  response.cookies.set(PROD_SESSION_COOKIE, await mintProdSessionCookie(user), {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_TTL_SECONDS, // aligned with the signed payload exp (CASA 2.2.3)
  });
  // An invite outranks the temporary site password: opening it also passes
  // the outer pre-launch gate, so invitees never see the password screen.
  response.cookies.set(ACCESS_COOKIE, await mintAccessCookie(), {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_TTL_SECONDS, // same bound as the session it accompanies
  });
  return response;
}
