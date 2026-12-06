/** GET /dock/assets/:file — Dock & Focus's own scripts and styles (an allow-list), for a V4 session only (server/vnext/v4.ts). */
import { handleDockAsset } from "@/server/vnext/v4";
import { handleVnextOptions } from "@/server/vnext/http";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  return handleDockAsset(request, file);
}

/** No preflight is ever served (as every vNext route). */
export function OPTIONS() {
  return handleVnextOptions();
}
