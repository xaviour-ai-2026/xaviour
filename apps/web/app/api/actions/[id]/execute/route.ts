/**
 * POST /api/actions/:id/execute — run a proposal through the full
 * authorization pipeline. Optional body {idempotencyKey} lets a client make a
 * retry provably the same attempt; omitted, the proposal id is the key, so a
 * double-submit cannot double-execute either way.
 *
 * Status codes carry the security outcome: 409 for refusals and duplicates,
 * 202 for an unknown external outcome awaiting reconciliation.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { execute } from "@/server/actions/engine";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = rejectCrossOrigin(request); // same-origin guard: refuse cross-site POSTs before any work
  if (denied) return denied;
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });
  const { id } = await params;

  let idempotencyKey: string | undefined;
  let clientBody: string | undefined;
  try {
    const body = (await request.json()) as { idempotencyKey?: string; draftBody?: string };
    if (typeof body?.idempotencyKey === "string" && body.idempotencyKey.length <= 128) {
      idempotencyKey = body.idempotencyKey;
    }
    // Draft body re-supplied for multi-task safety; the engine only accepts it
    // when it hashes to exactly what the proposal recorded. Never authority.
    if (typeof body?.draftBody === "string" && body.draftBody.length <= 20_000) {
      clientBody = body.draftBody;
    }
  } catch {
    /* no body is fine — the proposal id becomes the key */
  }

  const result = await execute(user, id, { idempotencyKey, clientBody });
  if (result.ok) {
    return NextResponse.json(
      result.status === "executed"
        ? {
            status: "executed",
            executionId: result.execution.id,
            executed: result.executedIds.length,
            // The owner's own Gmail ids (draft id, message id) — needed by the
            // composer to open/send what it just saved.
            executedIds: result.executedIds,
            googleRef: result.execution.googleResourceRef ?? null,
            skipped: result.skipped,
          }
        : {
            status: "already_executed",
            executionId: result.execution.id,
            // A replayed idempotency slot is a SUCCESS for the caller — hand
            // back the same ids the original execution produced, so a retry
            // can recover the draft it already created.
            executedIds:
              (result.execution.result as { executedIds?: string[] } | null)?.executedIds ?? [],
            googleRef: result.execution.googleResourceRef ?? null,
            result: result.execution.result,
          },
    );
  }
  const status = result.status === "needs_reconcile" ? 202 : result.status === "refused" ? 409 : 409;
  return NextResponse.json(
    { status: result.status, error: "outcome" in result ? result.outcome : result.status, reason: result.reason },
    { status },
  );
}
