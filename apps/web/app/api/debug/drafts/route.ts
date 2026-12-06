/**
 * Dev-only Drafting validation: prepare drafts for up to 5 reply-worthy Today
 * cards and report everything a human reviewer needs — the context that was
 * supplied (post-scrub), which Sent examples were picked and why, the draft,
 * tokens / cost / latency. READ-ONLY: no Gmail writes, no send. 404 in prod.
 * GET ?ids=d-a,d-b (explicit) or ?n=5 (first N draftable cards).
 */
import { NextResponse } from "next/server";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import { getSessionProvider } from "@/server/identity";

import { getSnapshot, readState } from "@/server/pipeline/store";
import { getOrPrepareDraft, getDraftTrace, getDraftStyle, isDraftable, loadThreadsFor, dispositionForMessage } from "@/server/pipeline/drafts";

export async function GET(request: Request) {
  if (process.env.NODE_ENV === "production") return NextResponse.json({ error: "Not available" }, { status: 404 });
  const user = await getSessionProvider().fromCookieHeader(request.headers.get("cookie"));
  if (!user) return NextResponse.json({ error: "No session — visit /api/auth/dev-session?user=a" }, { status: 401 });
  const ctx = await resolveDefaultAccountContext(user);
  if (!ctx) return NextResponse.json({ error: "Not connected" }, { status: 409 });

  const url = new URL(request.url);
  // ?candidates=1 → recent human inbound messages worth drafting for (id, sender, subject) — pick UAT targets from these.
  if (url.searchParams.get("candidates") === "1") {
    const { index } = readState(user);
    await getSnapshot(user, ctx);
    const { index: idx2 } = readState(user);
    const list = (idx2.length ? idx2 : index).filter((m) => !m.sentByMe && m.category === "human" && !m.isFromNoReply).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, 25)
      .map((m) => ({ id: m.id, from: `${m.fromName} <${m.fromEmail}>`, subject: m.subject, at: m.receivedAt.slice(0, 10) }));
    return NextResponse.json({ candidates: list });
  }
  // ?widen=0 with mids → baseline (held pool only) for A/B; ?fresh=1 bypasses the draft cache.
  const widen = url.searchParams.get("widen") !== "0";
  const fresh = url.searchParams.get("fresh") === "1";
  const explicit = url.searchParams.get("ids")?.split(",").filter(Boolean);
  // ?mids=<gmailId>,… : draft for explicit messages (validation of threads not currently in Today). Read-only.
  const mids = url.searchParams.get("mids")?.split(",").filter(Boolean).slice(0, 5);
  const n = Math.min(5, Number(url.searchParams.get("n") ?? 5));
  const snap = await getSnapshot(user, ctx);
  if (mids?.length) await loadThreadsFor(ctx, mids, snap.user.fullName, user);
  const ids = mids?.map((m) => `d-${m}`) ?? explicit ?? snap.decisions.filter((d) => isDraftable(d.decisionId) && d.state !== "decided").slice(0, n).map((d) => d.decisionId);
  const out = [];
  for (const id of ids) {
    const d = snap.decisions.find((x) => x.decisionId === id);
    const started = Date.now();
    const dispo = await dispositionForMessage(ctx, id, user);
    const draft = await getOrPrepareDraft(ctx, id, { widen, fresh }, user);
    const trace = getDraftTrace(id, user);
    const { messages } = readState(user);
    const target = messages.find((m) => m.id === d?.sourceRef.providerMessageId);
    out.push({
      decisionId: id, from: d?.person.name ?? target?.from.name, fromEmail: target?.from.email, company: d?.company, subject: d?.headline ?? target?.subject,
      disposition: dispo ? { disposition: dispo.disposition, why: dispo.why, commitment: dispo.commitment ?? null, score: dispo.score } : null,
      bedrockCalled: !!draft.usage && draft.usage.inputTokens > 0,
      inbound: target ? target.bodyText.slice(0, 600) : "(not in working set)",
      style: getDraftStyle(id, user),
      context: trace ? { threadMsgs: trace.threadMsgs, commitments: trace.commitments, payloadChars: trace.payloadChars, truncated: trace.truncated, widened: trace.widened ?? 0, sentExamples: trace.sentExamples } : null,
      draft: { status: draft.status, subject: draft.subject ?? null, body: draft.body ?? null, intent: draft.intent ?? null, note: draft.note ?? null },
      usage: draft.usage ?? null, wallMs: Date.now() - started,
    });
  }
  return NextResponse.json({ count: out.length, drafts: out });
}
