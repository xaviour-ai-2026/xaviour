/**
 * Dev-only inspection: how state reconciliation reads EVERY actionable family
 * (all lifecycle states, not just the ones shown) against the last sync's
 * corpus. Read-only — no Gmail writes, no cache writes. 404 in production.
 */
import { NextResponse } from "next/server";
import { resolveDefaultAccountContext } from "@/server/google/accountContext";
import { getSessionProvider } from "@/server/identity";

import { getSnapshot, debugReconcileState } from "@/server/pipeline/store";
import { reconcileActionable, wroteBackAfter } from "@/server/pipeline/reconcile";

export async function GET(request: Request) {
  if (process.env.NODE_ENV === "production") return NextResponse.json({ error: "Not available" }, { status: 404 });
  const user = await getSessionProvider().fromCookieHeader(request.headers.get("cookie"));
  if (!user) return NextResponse.json({ error: "No session — visit /api/auth/dev-session?user=a" }, { status: 401 });
  const ctx = await resolveDefaultAccountContext(user);
  if (!ctx) return NextResponse.json({ error: "Not connected" }, { status: 409 });

  const force = new URL(request.url).searchParams.get("refresh") === "1";
  await getSnapshot(user, ctx, force);
  const { actionables, corpus, decisions } = debugReconcileState(user);
  const families = actionables.map((f) => {
    const r = reconcileActionable(f, corpus);
    return {
      sender: f.fromEmail, family: f.actionFamily, resource: f.resource || null, state: f.state, reopenedFrom: f.reopenedFrom ?? null,
      primary: { at: f.primary.receivedAt, subject: f.primary.subject }, reminders: f.context.length,
      resolution: r ? { strength: r.strength, relation: r.relation, score: r.score, superseded: r.superseded, why: r.why, evidence: r.evidence.map((m) => `${m.receivedAt.slice(0, 16)} ${m.subject}`) } : null,
      wroteBack: r ? null : wroteBackAfter(f, corpus)?.receivedAt ?? null,
    };
  });
  const cards = decisions.map((d) => ({ id: d.decisionId, family: d.family, kicker: d.kicker, lead: d.lead, primary: d.primary?.label, secondary: d.secondary?.label, more: d.alternatives.map((a) => a.title), related: (d.related ?? []).map((r) => r.label), reconciled: d.reconciled ?? null }));
  return NextResponse.json({ corpusSize: corpus.length, families, cards });
}
