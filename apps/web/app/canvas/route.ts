/**
 * Internal destination of the `/` rewrite (next.config) for requests that carry a session cookie. Serves the vNext canvas,
 * the enrol page, or redirects to /classic or to / with the stale cookie cleared. Never linked directly.
 */
import { handleVnextOptions } from "@/server/vnext/http";
import { handleVnextPage } from "@/server/vnext/httpPages";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handleVnextPage(request, undefined, { root: true });
}

export function OPTIONS() {
  return handleVnextOptions();
}
