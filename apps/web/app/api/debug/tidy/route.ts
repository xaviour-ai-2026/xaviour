/**
 * Dev-only Tidy validation probe — READ-ONLY. Runs the live decision engine
 * (decide(): semantics → policy) over a bounded real sample of each of the five
 * production classes and reports lane / confidence / destination / signals.
 * NOTHING is written: no Gmail mutation, no Review queueing, no batch prepared.
 * 404 in prod.  GET ?per=<n per class, ≤15>
 */
import { NextResponse } from "next/server";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import { getSessionProvider } from "@/server/identity";

import { fetchMetadataBatch, listMessageIds, type MessageMetadata } from "@/server/google/gmail";
import { decide } from "@/server/pipeline/decision";
import { getPipelineEnv } from "@/server/pipeline/env";
import { getSnapshot } from "@/server/pipeline/store";

const CLASSES: { key: string; lane: "safe_noise" | "reference"; q: string }[] = [
  { key: "1_obvious_noise", lane: "safe_noise", q: "in:inbox category:promotions older_than:14d -is:starred -is:important" },
  { key: "2_reference_records", lane: "reference", q: 'in:inbox older_than:7d -is:starred -is:important {subject:receipt subject:invoice subject:"order confirmation" subject:"payment received"}' },
  { key: "3_stale_lifecycle", lane: "safe_noise", q: 'in:inbox older_than:35d {subject:shipped subject:delivered subject:"out for delivery" subject:"application received" subject:"terms of service" subject:"policy update" subject:welcome}' },
  { key: "4_protected_actionable", lane: "safe_noise", q: 'in:inbox {subject:"verification code" subject:"sign-in" subject:statement subject:"action required" subject:"payment failed" from:santander from:revolut from:revenue}' },
  { key: "5_ambiguous", lane: "safe_noise", q: "in:inbox older_than:7d -category:promotions -category:social -is:starred -is:important -subject:receipt -subject:invoice" },
];

export async function GET(request: Request) {
  if (process.env.NODE_ENV === "production") return NextResponse.json({ error: "Not available" }, { status: 404 });
  const user = await getSessionProvider().fromCookieHeader(request.headers.get("cookie"));
  if (!user) return NextResponse.json({ error: "No session — visit /api/auth/dev-session?user=a" }, { status: 401 });
  const ctx = await resolveDefaultAccountContext(user);
  if (!ctx) return NextResponse.json({ error: "Not connected" }, { status: 409 });

  const url = new URL(request.url);
  const per = Math.min(15, Number(url.searchParams.get("per") ?? 10));
  const snap = await getSnapshot(user, ctx);
  const env = await getPipelineEnv(user, ctx.account.id);
  const index = env.index.getIndexedMessages();
  const senderCounts = new Map<string, number>();
  const myThreads = new Set<string>();
  const sentToDomains = new Set<string>();
  for (const m of index) { senderCounts.set(m.fromEmail, (senderCounts.get(m.fromEmail) ?? 0) + 1); if (m.sentByMe) myThreads.add(m.threadId); }
  for (const m of index) if (myThreads.has(m.threadId) && !m.sentByMe) sentToDomains.add(m.fromEmail.split("@")[1] ?? "");

  const out = [];
  for (const c of CLASSES) {
    const { ids } = await listMessageIds(ctx, c.q, per);
    const metas: MessageMetadata[] = await fetchMetadataBatch(ctx, ids, snap.user.fullName);
    const rows = metas.map((m) => {
      const d = decide(m, c.lane, { myThreads, sentToDomains, senderCount: senderCounts.get(m.fromEmail) ?? 0, prefs: env.prefs, profiles: env.profiles });
      return {
        from: m.fromName || m.fromEmail, fromEmail: m.fromEmail, subject: m.subject.slice(0, 70), age: m.receivedAt.slice(0, 10),
        wouldDo: d.confidence === "high" ? (c.lane === "reference" ? "FILE → Xaviour/Reference (archive, searchable, undoable)" : "TIDY → Xaviour/Tidy-7d (archive, undoable)")
          : d.confidence === "uncertain" ? "HOLD → Review (asks you; nothing moves)"
          : d.confidence === "actionable" ? "NEVER TIDY — actionable, stays with you (Today/Review)"
          : `NEVER TOUCH — protected (${d.protectedFamily})`,
        confidence: d.confidence, destination: d.destination, userRule: d.userRule?.ruleId ?? null,
        why: d.signals.map((s) => `${s.weight === 1 ? "+" : s.weight === -1 ? "−" : "·"} ${s.detail}`),
        summary: d.summary,
      };
    });
    const tally: Record<string, number> = {};
    for (const r of rows) tally[r.confidence] = (tally[r.confidence] ?? 0) + 1;
    out.push({ class: c.key, proposedLane: c.lane, query: c.q, sampled: rows.length, tally, rows });
  }
  return NextResponse.json({ probe: "read-only — no Gmail writes, no Review queueing, no batches", classes: out });
}
