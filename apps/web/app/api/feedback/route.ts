/**
 * POST /api/feedback — in-app tester feedback (bugs, ideas, confusing moments).
 * Authenticated (session cookie or mobile bearer), same-origin guarded, strict
 * schema, identity from the session only. See server/feedback/api.ts.
 */
import { handleFeedback } from "@/server/feedback/api";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return handleFeedback(request);
}
