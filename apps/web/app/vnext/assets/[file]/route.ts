/**
 * GET /vnext/assets/:file — the canvas's own scripts and styles (an allow-list of four names), for an allowed session
 * only. See server/vnext/http.ts.
 */
import { handleVnextOptions } from "@/server/vnext/http";
import { handleVnextAsset } from "@/server/vnext/httpPages";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  return handleVnextAsset(request, file);
}

/** No preflight is ever served: 404, flag on or off (server/vnext/http.ts). */
export function OPTIONS() {
  return handleVnextOptions();
}
