/**
 * OAuth callback for BOTH Google flows (they share one registered redirect
 * URI; the signed state's `f:"si"` marker routes between them):
 *  - identity sign-in → Early Access capacity gate (allowlist = override) → session cookie;
 *  - connected-account consent → validate state/PKCE (carried in a signed
 *    HttpOnly txn cookie, so any server task can complete the exchange) →
 *    persist encrypted account/token → redirect to /.
 * Every rejection is explicit; nothing is stored on failure. A browser-facing
 * failure redirects to "/" with a generic notice (never a JSON dead-end, and
 * no oracle about which check failed). Errors never include token material.
 * Drop-off telemetry (27 Nov 2026): every failure or refusal writes one `[funnel] …_failed` / `signin_refused` line
 * with a closed reason code only — no email, no tenant or user id, no token, no free text from Google.
 */
import { NextResponse } from "next/server";
import { getSessionProvider } from "@/server/identity";
import { getVault } from "@/server/vault";
import { CONNECT_TXN_COOKIE, OAuthFlow } from "@/server/google/oauthFlow";
import { SigninFlow, type SigninStatePayload } from "@/server/google/signinFlow";
import { getBroker } from "@/server/google/accountContext";
import { deriveSigningKey, verifyPayload } from "@/server/crypto";
import { identityIdsFor, isInvited } from "@/server/identity/googleSignin";
import { admissionFor, admitEarlyAccess } from "@/server/identity/earlyAccess";
import { PROD_SESSION_COOKIE, SESSION_TTL_SECONDS, mintProdSessionCookie } from "@/server/identity/prodSession";
import { resolveLiveConnection, signinDestination } from "@/server/identity/connectionState";
import { kickIngest } from "@/server/vnext/ingest";
import { enrollInBeta } from "@/server/vnext/beta";
import { betaOnboardingOn, vnextFeatureOn } from "@/server/vnext/gate";

/** Read one cookie value from the raw header; null when absent. */
function cookieValue(request: Request, name: string): string | null {
  return (
    request.headers
      .get("cookie")
      ?.split(/;\s*/)
      .find((c) => c.startsWith(`${name}=`))
      ?.slice(name.length + 1) ?? null
  );
}

const clearCookie = { path: "/", maxAge: 0 } as const;

/** Google's ?error= value reduced to a short code (access_denied, …); anything else is "other", never echoed raw. */
const googleCode = (params: URLSearchParams): string => {
  const e = params.get("error");
  return e ? ` google=${/^[a-z_]{1,40}$/.test(e) ? e : "other"}` : "";
};

/** The two flows share one redirect URI; the state's `f:"si"` marker says
 * which one this callback belongs to. Verification here is only ROUTING —
 * the flow itself re-verifies everything. */
async function isSigninState(params: URLSearchParams): Promise<boolean> {
  const state = params.get("state");
  if (!state) return false;
  const payload = verifyPayload<SigninStatePayload>(state, await deriveSigningKey("oauth-state"));
  return payload?.f === "si";
}

/** Identity sign-in: verified Google identity → capacity gate → session cookie → app or data OAuth. */
async function handleSignin(request: Request, params: URLSearchParams): Promise<Response> {
  const base = process.env.XAVIOUR_APP_BASE_URL ?? request.url;
  const txnCookie = cookieValue(request, "xav_signin");
  const result = await new SigninFlow().handleCallback(txnCookie, params);
  if (!result.ok) {
    console.log(`[funnel] signin_failed reason=${result.failure}${googleCode(params)}`);
    // One generic failure surface — no oracle about which check failed.
    const response = NextResponse.redirect(new URL("/?signin=error", base), 303);
    response.cookies.set("xav_signin", "", clearCookie);
    return response;
  }
  const ids = identityIdsFor(result.sub);
  const user = { ...ids, sessionId: "signin" };
  // Early Access: an existing user always gets in; a new one only while a place is free under the cap —
  // and, invite-only, only when the founder's list names this verified email (admissionFor). The decision
  // and the tenant/user creation are one atomic database call — a refusal leaves no tenant and no session.
  const invited = await isInvited(result.email);
  const gate = admissionFor(invited);
  const admission = await admitEarlyAccess(user, gate);
  console.log(`[funnel] signin_ok admitted=${admission.admitted} invited=${invited} tenant=${ids.tenantId}`);
  if (!admission.admitted) {
    console.log(`[funnel] signin_refused reason=${gate.cap === 0 ? "invite_only" : "full"} invited=${invited}`);
    const response = NextResponse.redirect(new URL("/?signin=full", base), 303);
    response.cookies.set("xav_signin", "", clearCookie);
    return response;
  }
  // Google's unverified-app flow, naturally: an invited user WITHOUT a live
  // Gmail/Calendar grant is sent straight into the data OAuth start (the
  // session cookie set below rides along on that redirect), so the next
  // screen is Google's warning + consent — never a Xaviour "connect" page.
  // A live grant goes to the app with no redundant consent.
  const vault = await getVault();
  const broker = await getBroker();
  const state = await resolveLiveConnection(user, {
    listAccounts: (u) => vault.listAccounts(u),
    accessTokenFor: (a) => broker.accessTokenFor(a),
  });
  const response = NextResponse.redirect(new URL(signinDestination(state), base), 303);
  response.cookies.set(PROD_SESSION_COOKIE, await mintProdSessionCookie(ids), {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_TTL_SECONDS, // aligned with the signed payload exp (CASA 2.2.3, ≤24 h)
  });
  response.cookies.set("xav_signin", "", clearCookie);
  return response;
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  if (await isSigninState(params)) {
    return handleSignin(request, params).catch((err) => {
      console.log("[funnel] signin_failed reason=server_error");
      throw err;
    });
  }

  const base = process.env.XAVIOUR_APP_BASE_URL ?? request.url;
  const user = await getSessionProvider().fromCookieHeader(request.headers.get("cookie"));
  if (!user) {
    console.log(`[funnel] consent_failed reason=no_session${googleCode(params)}`);
    // Session expired mid-consent: back to the root (sign-in) — a browser
    // mid-redirect must never land on raw JSON. Nothing was stored.
    const response = NextResponse.redirect(new URL("/", base), 303);
    response.cookies.set(CONNECT_TXN_COOKIE, "", clearCookie);
    return response;
  }
  try {
    const flow = new OAuthFlow({ vault: await getVault() });
    const result = await flow.handleCallback(user, params, cookieValue(request, CONNECT_TXN_COOKIE));
    if (!result.ok) {
      console.log(`[funnel] consent_failed reason=${result.failure}${googleCode(params)}`);
      // Back to the Connect screen with a generic notice — the user can simply
      // try again; nothing was stored, no token material is in play.
      const response = NextResponse.redirect(new URL("/?connect=error", base), 303);
      response.cookies.set(CONNECT_TXN_COOKIE, "", clearCookie);
      return response;
    }
    (await getBroker()).prime(result.account.id, result.accessToken, result.expiresInSeconds);
    console.log(`[funnel] consent_ok tenant=${user.tenantId}`);
    // Beta onboarding (td77): consent is the moment to take a beta place — the same atomic, capped vnext_beta_enroll
    // the Join form uses; a full beta is not an error (the root then shows Full). Never fails the redirect.
    if (betaOnboardingOn() && vnextFeatureOn()) {
      try {
        const r = await enrollInBeta(user);
        console.log(`[funnel] enrolled via=consent ok=${r.ok} ${r.ok ? `created=${r.created}` : `reason=${r.reason}`} tenant=${user.tenantId}`);
      } catch (err) {
        console.warn(`[funnel] enroll via=consent failed tenant=${user.tenantId}`, err instanceof Error ? err.message : "");
      }
    }
    // The first read of the mailbox starts now (if this user is enrolled), so the
    // canvas is not waiting on its own first poll to begin. Never fails the redirect.
    await kickIngest(user);
    // Behind the ALB request.url is the task's internal hostname; the base is
    // config. Root re-resolves server-side state and now sees the connection.
    const response = NextResponse.redirect(new URL("/", base), 303);
    response.cookies.set(CONNECT_TXN_COOKIE, "", clearCookie);
    return response;
  } catch {
    console.log("[funnel] consent_failed reason=server_error");
    // Infrastructure failure (DB/KMS/network) mid-exchange: same generic
    // browser-facing surface as any other failure — no internal error text,
    // no JSON dead-end, txn cookie cleared. Never converted to a reconnect.
    const response = NextResponse.redirect(new URL("/?connect=error", base), 303);
    response.cookies.set(CONNECT_TXN_COOKIE, "", clearCookie);
    return response;
  }
}
