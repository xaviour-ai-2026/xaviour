/**
 * POST /api/auth/logout — destroys the Xaviour session cookie and returns to
 * the sign-in surface. The temporary site-access cookie deliberately remains:
 * the outer gate authorizes the SURFACE, not the person.
 */
import { NextResponse, type NextRequest } from "next/server";
import { PROD_SESSION_COOKIE } from "../../../../server/identity/prodSession";
import { DEV_SESSION_COOKIE } from "../../../../server/identity";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<Response> {
  const denied = rejectCrossOrigin(request); // same-origin guard: refuse cross-site POSTs before any work
  if (denied) return denied;
  const base = process.env.XAVIOUR_APP_BASE_URL ?? request.url;
  const response = NextResponse.redirect(new URL("/", base), 303);
  response.cookies.set(PROD_SESSION_COOKIE, "", { path: "/", maxAge: 0 });
  response.cookies.set(DEV_SESSION_COOKIE, "", { path: "/", maxAge: 0 });
  return response;
}
