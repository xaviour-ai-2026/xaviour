/**
 * Dev-only verification endpoint: current Gmail labelIds for explicit message
 * ids (metadata read, no bodies). Used to prove Tidy batches did exactly what
 * they claimed. 404 in production.
 */
import { NextResponse } from "next/server";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import { getSessionProvider } from "@/server/identity";

import { fetchMetadataBatch } from "@/server/google/gmail";
import { rejectCrossOrigin } from "@/server/identity/sameOrigin";

export async function POST(request: Request) {
  const denied = rejectCrossOrigin(request); // same-origin guard: refuse cross-site POSTs before any work
  if (denied) return denied;
  if (process.env.NODE_ENV === "production") {
    return NextResponse.json({ error: "Not available" }, { status: 404 });
  }
  const user = await getSessionProvider().fromCookieHeader(request.headers.get("cookie"));
  if (!user) return NextResponse.json({ error: "No session — visit /api/auth/dev-session?user=a" }, { status: 401 });
  const ctx = await resolveDefaultAccountContext(user);
  if (!ctx) return NextResponse.json({ error: "Not connected" }, { status: 409 });

  const { ids } = (await request.json()) as { ids: string[] };
  const metas = await fetchMetadataBatch(ctx, ids.slice(0, 200), "");
  return NextResponse.json(
    metas.map((m) => ({ id: m.id, sender: m.fromEmail, unread: m.unread, labelIds: m.labelIds })),
  );
}
