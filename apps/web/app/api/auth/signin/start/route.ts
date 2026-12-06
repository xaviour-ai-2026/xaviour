/**
 * GET /api/auth/signin/start — "Continue with Google".
 * Sets the short-lived pre-session nonce cookie the callback will demand,
 * then redirects to Google with openid+email only. Admission is decided by
 * the server-side invited_emails allowlist in the callback, nothing earlier.
 */
import { NextResponse, type NextRequest } from "next/server";
import { betaOnboardingOn } from "@/server/vnext/gate";
import { clientIp, signinLimiter } from "@/server/http/rateLimit";
import { SigninFlow } from "../../../../../server/google/signinFlow";

export const dynamic = "force-dynamic";
const SIGNIN_NONCE_COOKIE = "xav_signin"; // route files may not export extras

export async function GET(request: NextRequest): Promise<Response> {
  const base = process.env.XAVIOUR_APP_BASE_URL ?? request.url;
  // Beta onboarding: a per-IP ceiling on starting Google sign-in (abuse brake; a person never reaches it).
  if (betaOnboardingOn() && !signinLimiter.allow(clientIp(request))) return NextResponse.redirect(new URL("/?signin=error", base), 303);
  const nonce = SigninFlow.mintNonce();
  // The cookie now carries the SIGNED transaction (nonce + PKCE verifier), so
  // any server task can complete the callback — no in-memory state to lose.
  const { url, txnCookie } = await new SigninFlow().beginSignin(nonce);
  const response = NextResponse.redirect(url, 303);
  response.cookies.set(SIGNIN_NONCE_COOKIE, txnCookie, {
    httpOnly: true,
    secure: true,
    sameSite: "lax", // must survive the top-level redirect back from Google
    path: "/",
    maxAge: 10 * 60,
  });
  return response;
}
