/**
 * POST /api/compose/shape — turn a stated intent into { subject, body } for the
 * compose canvas. Session-gated, hard-validated, and PURELY text shaping: no
 * Gmail call, no action proposal, no execution. Saving or sending the result
 * still goes through the normal typed action pipeline, where recipients are
 * derived server-side — this endpoint can never address or send anything.
 *
 * Failures return a generic message: an internal error string could carry
 * model or provider detail, and the client has no use for it.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { resolveUser } from "@/server/identity";
import { shapeIntent } from "@/server/compose/shapeIntent";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";
import { withRequestLocale } from "@/server/i18n/context";
import { recordLegacySpend, spendGate } from "@/server/vnext/spendGuard";

/**
 * The complete accepted body — .strict(), so an unexpected key is a 400 rather
 * than something silently ignored. senderName is the user's own name for the
 * sign-off; it is never used for routing, recipients or lookup.
 */
const BodySchema = z
  .object({
    intent: z.string().min(1).max(4000),
    recipientNames: z.array(z.string().min(1).max(120)).max(10).optional(),
    senderName: z.string().min(1).max(120).optional(),
    tone: z.enum(["neutral", "warm", "formal", "direct", "shorter"]).optional(),
    previous: z.object({ subject: z.string().max(160), body: z.string().min(1).max(20_000) }).strict().optional(),
  })
  .strict();

async function handlePOST(request: Request) {
  const denied = rejectCrossOrigin(request); // same-origin guard: refuse cross-site POSTs before any work
  if (denied) return denied;
  const user = await resolveUser(request);
  if (!user) return NextResponse.json({ error: "No session." }, { status: 401 });

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  }
  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ error: "Invalid compose payload." }, { status: 400 });

  try {
    // Both daily limits before any model call, and the spend stored after it (spendGuard.ts, 6 Dec 2026).
    // Over a limit the structured (no-model) shaping still answers, so compose keeps working.
    const mayModel = (await spendGate(user)).ok;
    const { subject, body, source } = await shapeIntent({
      intent: parsed.data.intent,
      recipientNames: parsed.data.recipientNames ?? [],
      senderName: parsed.data.senderName,
      tone: parsed.data.tone,
      previous: parsed.data.previous,
    }, { ...(mayModel ? {} : { provider: null }), onUsage: (u) => recordLegacySpend(user, "legacy.compose", u) });
    return NextResponse.json({ subject, body, source });
  } catch {
    // shapeIntent falls back rather than throwing, so this is a real surprise.
    return NextResponse.json({ error: "Compose is unavailable right now." }, { status: 503 });
  }
}

/** Runs the handler in the user's resolved language (server/i18n/context.ts): replies, moments and drafts follow it. */
export async function POST(request: Request) {
  return withRequestLocale(request, await resolveUser(request).catch(() => null), () => handlePOST(request));
}
