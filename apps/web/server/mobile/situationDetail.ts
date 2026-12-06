/**
 * On-demand detail for one mobile Situation (the v4 detail sheet's deeper layer).
 *
 * Fetched only when the sheet opens, so the main projection stays compact. Reuses the existing
 * bounded, never-stored readers (details.decisionDetail / reviewDetail / signalDetail) and the
 * snapshot; nothing here prepares, generates or writes. When a source read fails the detail
 * degrades to what the snapshot already knows — it never fills a gap with invented content.
 */
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountContext } from "../google/accountContext";
import type { Snapshot } from "../pipeline/store";
import * as details from "../pipeline/details";
import * as drafts from "../pipeline/drafts";
import * as tidyApi from "../pipeline/tidyApi";
import { mobileCopy } from "./situationsCopy";
import { findSituation, rawIdOf, shortDate } from "./situations";
import type { MobileSituationsResponse, SituationDetailDTO } from "./situationsContract";

const EXCERPT_MAX = 700;
const clip = (s: string | null | undefined) => (s && s.trim() ? (s.trim().length > EXCERPT_MAX ? `${s.trim().slice(0, EXCERPT_MAX)}…` : s.trim()) : null);
const nonEmpty = (s: string | null | undefined) => (s && s.trim() ? s.trim() : null);

export async function situationDetail(
  user: AuthenticatedUser,
  ctx: GoogleAccountContext | null,
  snapshot: Snapshot,
  projection: MobileSituationsResponse,
  id: string,
  idKey: string,
): Promise<SituationDetailDTO | null> {
  const found = findSituation(projection, id);
  if (!found) return null;
  const L = mobileCopy().detail;
  const raw = rawIdOf(snapshot, idKey, id); // the store id behind the opaque public id
  const base: SituationDetailDTO = {
    situationId: id, version: found.version, verified: null, evidence: null, timeline: [], calendar: [], people: [], sources: [], prepared: null, excerpt: null,
  };

  if (id.startsWith("t:")) {
    const d = snapshot.decisions.find((x) => x.decisionId === raw);
    if (!d || "liveId" in found) return base;
    const lines = [...(d.facts ?? []).map((f) => `${f.label} · ${f.value}`), ...(d.reconciled ? [d.reconciled.why] : [])].filter(Boolean);
    const thread = ctx ? await details.decisionDetail(ctx, d.decisionId, user).catch(() => null) : null;
    const cached = drafts.getCachedDraft(d.decisionId, user);
    return {
      ...base,
      verified: lines.length ? { label: L.checked, lines } : null,
      evidence: d.reasons.length ? { title: L.why, lines: d.reasons.map((r) => ({ text: nonEmpty(r.detail) ? `${r.title} — ${r.detail}` : r.title, source: null })) } : null,
      timeline: (thread?.thread ?? []).slice(0, 6).map((m) => ({ when: m.receivedAt, source: m.sentByMe ? L.you : m.from, text: m.subject })),
      calendar: snapshot.calendar.items.slice(0, 4).map((e) => ({ when: e.timeLabel, text: e.title })),
      people: found.party ? [found.party] : [],
      sources: [
        ...(thread ? [{ title: thread.original.subject, meta: `${thread.original.from} · ${mobileCopy().gmail}` }] : []),
        ...(d.related ?? []).map((r) => ({ title: r.subject, meta: r.label })),
      ],
      prepared: found.prepared && cached?.status === "ready" && cached.body ? { ...found.prepared, text: cached.body, status: "ready" } : found.prepared,
      excerpt: clip(thread?.original.body) ?? clip(d.evidenceExcerpt),
    };
  }

  if (id.startsWith("d:")) {
    const r = snapshot.review.find((x) => x.reviewId === raw);
    if (!r || "liveId" in found) return base;
    const more = ctx ? await details.reviewDetail(ctx, r.reviewId, user).catch(() => null) : null;
    const evidence = [nonEmpty(r.evidence), nonEmpty(r.belief), nonEmpty(r.why)].filter((t): t is string => !!t);
    return {
      ...base,
      verified: nonEmpty(r.thinks) ? { label: L.checked, lines: [r.thinks!] } : null,
      evidence: evidence.length ? { title: L.why, lines: evidence.map((text) => ({ text, source: null })) } : null,
      timeline: (more?.thread ?? []).slice(0, 6).map((m) => ({ when: m.receivedAt, source: m.sentByMe ? L.you : m.from, text: m.subject })),
      people: found.party ? [found.party] : [],
      sources: (more?.previous ?? []).map((p) => ({ title: p.subject, meta: shortDate(p.receivedAt) })),
      excerpt: clip(more?.excerpt) ?? clip(r.narrative),
    };
  }

  if (id.startsWith("w:")) {
    const w = snapshot.waiting.find((x) => x.waitingId === raw);
    if (!w || "liveId" in found) return base;
    return {
      ...base,
      timeline: [{ when: w.waitingSince, source: w.sourceRef.sender, text: w.subject }],
      people: found.party ? [found.party] : [],
      sources: [{ title: w.subject, meta: `${w.sourceRef.sender} · ${mobileCopy().gmail}` }],
      prepared: found.prepared,
      excerpt: clip(w.narrative),
    };
  }

  if (id === "tidy:plan") {
    if ("liveId" in found || !found.tidy) return base;
    const history = await tidyApi.tidyHistory(user).catch(() => []);
    const t = found.tidy;
    return {
      ...base,
      // Human outcomes only (2026-10-06): what was handled, confirmed, brought back or is still being checked.
      // Never a job id, an execution id or an audit note.
      verified: { label: mobileCopy().section.tidy.title, lines: t.handled.lines },
      timeline: history.filter((h) => h.itemCount > 0).slice(0, 5).map((h) => ({ when: h.at, source: mobileCopy().section.tidy.title, text: `${h.action} · ${h.itemCount}` })),
      sources: (t.handled.categories.length ? t.handled.categories : t.groups).map((g) => ({ title: g.label, meta: String(g.count) })),
      excerpt: t.protectedGroups.length ? `${L.kept}: ${t.protectedGroups.map((g) => g.label).join(" · ")}` : null,
    };
  }

  if (id.startsWith("l:") && "liveId" in found && raw) {
    const glance = ctx ? await details.signalDetail(ctx, raw, user).catch(() => null) : null;
    return {
      ...base,
      verified: glance?.facts.length ? { label: L.checked, lines: glance.facts.map((f) => `${f.label} · ${f.value}`) } : null,
      timeline: found.context,
      sources: glance ? [{ title: glance.subject, meta: `${glance.from} · ${mobileCopy().gmail}` }] : [],
      excerpt: clip(glance?.excerpt),
    };
  }
  return base;
}
