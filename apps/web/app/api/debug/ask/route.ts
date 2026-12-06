/**
 * Dev-only Ask Xaviour validation: run one question (or confirm one proposed
 * action) and report route, sources, whether Bedrock was needed, the answer,
 * grounding, tokens / cost / latency and any proposed actions. READ-ONLY for
 * Gmail (bounded body reads only); confirmations run the same allowlisted local
 * mutations the UI would. 404 in prod.
 *   GET ?q=<question>[&c=<conversationId>]           → ask
 *   GET ?confirm=<exchangeId>&key=<actionKey>&c=<id>  → confirm a proposed action
 */
import { NextResponse } from "next/server";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import { getSessionProvider } from "@/server/identity";

import { ask, confirmAsk, getAskTrace, openObject, resetAskSession, restoreAsk } from "@/server/ask/ask";

export async function GET(request: Request) {
  if (process.env.NODE_ENV === "production") return NextResponse.json({ error: "Not available" }, { status: 404 });
  const user = await getSessionProvider().fromCookieHeader(request.headers.get("cookie"));
  if (!user) return NextResponse.json({ error: "No session — visit /api/auth/dev-session?user=a" }, { status: 401 });
  const ctx = await resolveDefaultAccountContext(user);
  if (!ctx) return NextResponse.json({ error: "Not connected" }, { status: 409 });

  const url = new URL(request.url);
  const c = url.searchParams.get("c") ?? "debug";
  if (url.searchParams.get("reset") === "1") { resetAskSession(user, c); return NextResponse.json({ reset: c }); }
  const confirm = url.searchParams.get("confirm"), restore = url.searchParams.get("restore"), open = url.searchParams.get("open");
  const ex = confirm ? await confirmAsk(user, ctx, c, confirm, url.searchParams.get("key") ?? "")
    : restore ? await restoreAsk(user, c, restore)
    : open ? await openObject(user, ctx, c, open.split(":")[0] ?? "", open.split(":").slice(1).join(":"))
    : await ask(user, ctx, url.searchParams.get("q") ?? "", c);
  return NextResponse.json({ conversationId: c, exchange: ex, trace: getAskTrace(ex.exchangeId) ?? null });
}
