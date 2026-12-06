/**
 * POST /api/v1/auth/session — dev-only mobile session bootstrap.
 *
 * The exact mobile counterpart of /api/auth/dev-session: same deterministic dev
 * users, same KEK-derived signing, same production 404. It returns a bearer
 * token instead of setting a cookie, because a native client cannot carry one.
 *
 * This is NOT the production sign-in. Phase 5 replaces the provider behind
 * `resolveUser`; this route disappears with it.
 */
import { NextResponse } from "next/server";
import { mintMobileSessionToken } from "@/server/identity";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";

export async function POST(request: Request) {
  if (process.env.NODE_ENV === "production") {
    return NextResponse.json({ error: "Not available" }, { status: 404 });
  }
  const user = new URL(request.url).searchParams.get("user") ?? "a";
  try {
    const session = await mintMobileSessionToken(user);
    return NextResponse.json(session);
  } catch (err) {
    logInternalError("api/v1/auth/session", err);
    return NextResponse.json(
      internalErrorBody(),
      { status: 400 },
    );
  }
}
