/**
 * OAuth entry point: requires an authenticated app session, creates a
 * state+PKCE transaction bound to it, and redirects to Google consent.
 * No session → 401 (the OAuth transaction MUST belong to someone).
 */
import { NextResponse } from "next/server";
import { getSessionProvider } from "@/server/identity";
import { getVault } from "@/server/vault";
import { CONNECT_TXN_COOKIE, OAuthFlow } from "@/server/google/oauthFlow";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";

export async function GET(request: Request) {
  try {
    const user = await getSessionProvider().fromCookieHeader(request.headers.get("cookie"));
    if (!user) {
      return NextResponse.json(
        { error: "No session — visit /api/auth/dev-session?user=a first." },
        { status: 401 },
      );
    }
    const flow = new OAuthFlow({ vault: await getVault() });
    const { url, txnCookie } = await flow.beginAuth(user);
    const response = NextResponse.redirect(url, 303);
    // The PKCE transaction rides with the browser (signed, HttpOnly) so ANY
    // server task can complete the callback — no in-memory state to lose.
    response.cookies.set(CONNECT_TXN_COOKIE, txnCookie, {
      httpOnly: true,
      // Unconditionally Secure (matches the signin txn cookie): this cookie
      // carries the PKCE verifier and must never travel over plaintext.
      secure: true,
      sameSite: "lax", // must survive the top-level redirect back from Google
      path: "/",
      maxAge: 10 * 60,
    });
    return response;
  } catch (err) {
    logInternalError("api/auth/google/start", err);
    return NextResponse.json(
      internalErrorBody(),
      { status: 500 },
    );
  }
}
