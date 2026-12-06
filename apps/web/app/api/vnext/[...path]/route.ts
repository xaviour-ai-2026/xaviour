/**
 * /api/vnext/* — the canonical vNext projection API (session, situations, detail, decision, correction), behind the
 * server-side gate. Identity, tenant and account come from the session only. See server/vnext/http.ts.
 */
import { handleVnextApi, handleVnextOptions } from "@/server/vnext/http";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handleVnextApi(request);
}

export async function POST(request: Request) {
  return handleVnextApi(request);
}

/** No preflight is ever served: 404, flag on or off (server/vnext/http.ts). */
export function OPTIONS() {
  return handleVnextOptions();
}
