/**
 * POST /api/actions/:id/confirm — record an explicit confirmation for one
 * proposal. The durable row is the authority; no `confirmed: true` flag from a
 * payload is ever accepted. Ownership is enforced by the user-scoped lookup.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { confirm } from "@/server/actions/engine";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = rejectCrossOrigin(request); // same-origin guard: refuse cross-site POSTs before any work
  if (denied) return denied;
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });
  const { id } = await params;
  const result = await confirm(user, id);
  if (!result.ok) return NextResponse.json({ error: result.reason }, { status: 409 });
  return NextResponse.json({ ok: true, confirmationId: result.confirmationId });
}
