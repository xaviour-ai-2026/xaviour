/**
 * GET /vnext — the vNext Enterprise canvas, behind the server-side gate (server/vnext/gate.ts). Off by default: the
 * existing app at / is untouched. A route handler, not a page, so the approved canvas markup is served unchanged and the
 * app's root layout and styles never wrap it. See server/vnext/http.ts.
 */
import { handleVnextOptions } from "@/server/vnext/http";
import { handleVnextPage } from "@/server/vnext/httpPages";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handleVnextPage(request);
}

/** No preflight is ever served: 404, flag on or off (server/vnext/http.ts). */
export function OPTIONS() {
  return handleVnextOptions();
}
