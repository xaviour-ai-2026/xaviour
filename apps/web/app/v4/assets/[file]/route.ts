/** GET /v4/assets/:file — the V4 canvas's own scripts and styles (an allow-list), for a V4 session only (server/vnext/v4.ts). */
import { handleV4Asset } from "@/server/vnext/v4";
import { handleVnextOptions } from "@/server/vnext/http";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  return handleV4Asset(request, file);
}

/** No preflight is ever served (as every vNext route). */
export function OPTIONS() {
  return handleVnextOptions();
}
