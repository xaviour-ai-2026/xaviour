/**
 * POST /api/actions/:id/undo — reverse a successful execution (`:id` is the
 * EXECUTION id). The inverse action comes from what was actually executed,
 * recorded server-side; the caller cannot describe what "undo" means.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { undo } from "@/server/actions/engine";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = rejectCrossOrigin(request); // same-origin guard: refuse cross-site POSTs before any work
  if (denied) return denied;
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });
  const { id } = await params;
  const result = await undo(user, id);
  if (result.ok && result.status === "executed") {
    return NextResponse.json({ status: "undone", executionId: result.execution.id, restored: result.executedIds.length });
  }
  return NextResponse.json(
    {
      status: result.ok ? result.status : result.status,
      error: !result.ok && "outcome" in result ? result.outcome : undefined,
      reason: result.ok ? "Already undone." : result.reason,
    },
    { status: 409 },
  );
}
