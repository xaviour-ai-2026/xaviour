/**
 * POST /api/mobile/auth/google/exchange — native iOS sign-in.
 *
 * Body: {code, codeVerifier, redirectUri, nonce} from the phone's PKCE flow
 * against the iOS OAuth client. The server exchanges the code with Google,
 * validates the ID token against the EXPECTED iOS client, applies the SAME
 * Early Access capacity gate as the web sign-in (allowlist = override only),
 * binds tenant/user deterministically (same derivation as the web sign-in), stores the refresh token in the encrypted vault, and returns ONLY
 * an opaque Xaviour mobile session plus minimal metadata. No Google token
 * ever leaves this process. Absent (404) unless XAVIOUR_IOS_OAUTH_CLIENT_ID is
 * configured — production is not, so this route does not exist there.
 *
 * Failures are one generic 401/409 — no oracle about which check failed —
 * and nothing is stored on failure.
 */
import { NextResponse } from "next/server";
import { MobileExchangeFlow, mobileAuthEnabled } from "@/server/google/mobileOAuth";
import { getBroker } from "@/server/google/accountContext";
import { getVault } from "@/server/vault";
import { identityIdsFor, isInvited } from "@/server/identity/googleSignin";
import { admissionFor, admitEarlyAccess } from "@/server/identity/earlyAccess";
import { getMobileSessions } from "@/server/identity/mobileSessions";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!mobileAuthEnabled()) return NextResponse.json({ error: "Not available" }, { status: 404 });
  const denied = rejectCrossOrigin(request);
  if (denied) return denied;

  let body: { code?: unknown; codeVerifier?: unknown; redirectUri?: unknown; nonce?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const fields = [body.code, body.codeVerifier, body.redirectUri, body.nonce];
  if (!fields.every((f) => typeof f === "string" && f.length > 0 && f.length <= 1024)) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  try {
    const flow = new MobileExchangeFlow({
      vault: await getVault(),
      identityIdsFor,
      admit: async (user, email) => admitEarlyAccess(user, admissionFor(await isInvited(email))),
    });
    const result = await flow.exchange({
      code: body.code as string,
      codeVerifier: body.codeVerifier as string,
      redirectUri: body.redirectUri as string,
      nonce: body.nonce as string,
    });
    if (!result.ok) {
      // Operator diagnostics: the failure FAMILY only — never a code, token,
      // email or identity. Enough to tell a Google rejection from a nonce or
      // audience mismatch when a real device run fails.
      console.warn(`[mobile-auth] exchange refused: ${result.failure}`);
      const status = result.failure === "not_admitted" ? 403 : result.failure === "duplicate_account" ? 409 : 401;
      // Generic surface: the failure family, never the detail. The 403 body keeps the existing
      // "not_invited" code the iOS app already handles (capacity full = not admitted).
      return NextResponse.json({ error: status === 403 ? "not_invited" : "sign_in_failed" }, { status });
    }
    (await getBroker()).prime(result.account.id, result.accessToken, result.expiresInSeconds);
    const session = await (await getMobileSessions()).mint(result.user, "ios");
    return NextResponse.json({
      session: { token: session.token, expiresAt: session.expiresAt },
      user: { id: result.user.userId, email: result.email },
      connection: { state: "connected", accountLabel: result.account.email },
    });
  } catch (err) {
    logInternalError("api/mobile/auth/google/exchange", err); // never echoes token material
    return NextResponse.json(internalErrorBody(), { status: 500 });
  }
}
