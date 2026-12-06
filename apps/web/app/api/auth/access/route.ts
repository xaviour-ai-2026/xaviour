/**
 * POST /api/auth/access — the temporary pre-launch gate's ONLY entry point.
 * Form-posted password, verified server-side in constant time, rate-limited
 * per client IP (ALB-appended rightmost X-Forwarded-For, spoof-resistant).
 * Success sets the signed access cookie and redirects to /. One generic
 * refusal for everything else — no oracle, nothing logged.
 */
import { NextResponse, type NextRequest } from "next/server";
import {
  ACCESS_COOKIE,
  attemptAllowed,
  mintAccessCookie,
  verifyAccessPassword,
} from "../../../../server/identity/accessGate";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";

export const dynamic = "force-dynamic";

/** The ALB appends the true client IP last; earlier entries are spoofable. */
function clientIp(request: NextRequest): string {
  const xff = request.headers.get("x-forwarded-for") ?? "";
  const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
  return parts[parts.length - 1] ?? "unknown";
}

export async function POST(request: NextRequest): Promise<Response> {
  const denied = rejectCrossOrigin(request); // same-origin guard: refuse cross-site POSTs before any work
  if (denied) return denied;
  const base = process.env.XAVIOUR_APP_BASE_URL ?? request.url;
  if (!attemptAllowed(clientIp(request))) {
    return new Response("Too many attempts. Try again in a few minutes.", { status: 429 });
  }
  const form = await request.formData().catch(() => null);
  const password = typeof form?.get("password") === "string" ? (form.get("password") as string) : "";
  if (!(await verifyAccessPassword(password))) {
    return NextResponse.redirect(new URL("/?access=denied", base), 303);
  }
  const response = NextResponse.redirect(new URL("/", base), 303);
  response.cookies.set(ACCESS_COOKIE, await mintAccessCookie(), {
    httpOnly: true,
    secure: true,
    sameSite: "lax", // survives the top-level redirect back from Google OAuth
    path: "/",
    maxAge: 30 * 24 * 60 * 60,
  });
  return response;
}
