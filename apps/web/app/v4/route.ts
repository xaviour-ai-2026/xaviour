/**
 * GET /v4 — the V4 Intelligence Canvas, behind the vNext gate plus the per-user V4 list (server/vnext/v4.ts). Off by
 * default; the current canvas at / is untouched. A route handler, not a page, so the markup is served as built.
 */
import { handleV4Page } from "@/server/vnext/v4";
import { handleVnextOptions } from "@/server/vnext/http";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handleV4Page(request);
}

/** No preflight is ever served (as every vNext route). */
export function OPTIONS() {
  return handleVnextOptions();
}
