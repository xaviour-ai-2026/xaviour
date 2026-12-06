/**
 * Dev-only session bootstrap: sets the signed dev-session cookie for a
 * deterministic local user ("a" by default, "?user=b" for a second user so
 * two browsers can prove multi-user isolation). 404s in production — the
 * real session provider arrives in Phase 5.
 */
import { NextResponse } from "next/server";
import { DEV_SESSION_COOKIE, mintDevSessionCookie } from "@/server/identity";
import { internalErrorBody, logInternalError } from "@/server/http/internalError";

export async function GET(request: Request) {
  if (process.env.NODE_ENV === "production") {
    return NextResponse.json({ error: "Not available" }, { status: 404 });
  }
  const user = new URL(request.url).searchParams.get("user") ?? "a";
  try {
    const cookie = await mintDevSessionCookie(user);
    const res = NextResponse.json({ ok: true, user: `dev-user-${user}` });
    res.headers.set(
      "Set-Cookie",
      `${DEV_SESSION_COOKIE}=${cookie}; Path=/; HttpOnly; SameSite=Lax`,
    );
    return res;
  } catch (err) {
    logInternalError("api/auth/dev-session", err);
    return NextResponse.json(
      internalErrorBody(),
      { status: 400 },
    );
  }
}
