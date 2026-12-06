/**
 * POST /api/actions/propose — create a typed action proposal.
 * Body: {action: {type, params}, origin?}. The action is parsed through the
 * closed vocabulary; tenant, user and Google account are resolved server-side
 * from the session and the vault — a payload can never name them.
 */
import { NextResponse } from "next/server";
import { resolveUser } from "@/server/identity";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import { propose } from "@/server/actions/engine";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";

export async function POST(request: Request) {
  const denied = rejectCrossOrigin(request); // same-origin guard: refuse cross-site POSTs before any work
  if (denied) return denied;
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });

  const ctx = await resolveDefaultAccountContext(user);
  if (!ctx) return NextResponse.json({ error: "Not connected", reconnectRequired: true }, { status: 409 });

  let body: { action?: unknown; origin?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Body must be JSON {action:{type,params}}." }, { status: 400 });
  }

  // Origin is a label for the audit trail, never authority: anything other
  // than an explicit user request is recorded as an AI recommendation.
  const origin = body.origin === "user" ? "user" : body.origin === "system" ? "system" : "ai_recommendation";
  // Release 111: Trash and Restore are never proposed through this generic route. They exist for Tidy's approved
  // cleanup only, which checks every message against the safe-to-clear rules first (pipeline/actions.ts).
  const type = (body.action as { type?: unknown } | null)?.type;
  if (type === "TRASH_MESSAGE" || type === "RESTORE_MESSAGE") return NextResponse.json({ error: "NOT_AVAILABLE_HERE", reason: "Moving mail to Trash is only available through a Tidy cleanup." }, { status: 409 });
  const result = await propose(user, ctx.account.id, { action: body.action, origin });
  if (!result.ok) {
    const status = result.outcome === "unknown_action" || result.outcome === "invalid_params" ? 400 : 409;
    return NextResponse.json({ error: result.outcome, reason: result.reason }, { status });
  }
  return NextResponse.json({
    proposalId: result.proposal.id,
    actionType: result.proposal.actionType,
    policyDecision: result.outcome,
    confirmationRequired: result.confirmationRequired,
    expiresAt: result.proposal.expiresAt,
  });
}
