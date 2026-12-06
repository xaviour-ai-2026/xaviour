"use client";

import { useCallback, useEffect, useState } from "react";
import type { ReviewDetail, ReviewItem } from "@xaviour/core/schemas";
import { HeroLine } from "@/components/ui/HeroLine";
import { toast } from "@/components/ui/Toast";
import type { DataProvider } from "@/lib/data/provider";
import { useData, useProviderQuery } from "@/lib/data/useData";
import { isStaleReview } from "@/lib/data/errors";
import { useT } from "@/lib/i18n/client";
import { ReviewCard } from "./ReviewCard";

/**
 * Review (UAT pass 2 — locked): where the user teaches Xaviour in seconds.
 * Only genuine semantic / preference ambiguity lives here (confident work is
 * in Today). A stack of cards with quick actions on the card; opening a card
 * loads bounded thread context into the sticky panel on the right. Empty is a
 * valid, intentional state.
 */
export function ReviewSpace() {
  const data = useData();
  const s = useT().t.review.space;
  const reviews = useProviderQuery(useCallback((d: DataProvider) => d.getReviewItems(), []));
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ReviewDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  // Answered cards stay on screen until the learn prompt is settled, then leave.
  const [answeredHere, setAnsweredHere] = useState<Set<string>>(new Set());
  const [settled, setSettled] = useState<Set<string>>(new Set());

  const visible = (reviews ?? [])
    .filter((r) => !settled.has(r.reviewId) && (r.state === "open" || answeredHere.has(r.reviewId)))
    .slice(0, 8);
  const answeredCount = (reviews ?? []).filter((r) => r.state === "answered").length;
  const empty = reviews !== undefined && visible.length === 0;

  useEffect(() => {
    if (!openId) { setDetail(null); return; }
    let alive = true;
    setDetail(null); setDetailError(null);
    data.getReviewDetail(openId).then((d) => alive && setDetail(d)).catch((e: unknown) => alive && setDetailError(e instanceof Error ? e.message : s.couldNotLoad));
    return () => { alive = false; };
  }, [data, openId, s]);

  // A verdict on a card the server no longer holds (snapshot rebuilt since the list loaded) is a
  // STALE card, not a fault (2026-09-06): say so, drop the card, and let the refreshed list arrive.
  const stale = useCallback((reviewId: string) => {
    toast(s.staleToast);
    setSettled((prev) => new Set(prev).add(reviewId));
  }, [s]);
  /** Resolves true only when the server accepted the verdict — the card never shows success before that. */
  const answer = useCallback(async (reviewId: string, choiceKey: string, label: string): Promise<boolean> => {
    try {
      await data.answerReview(reviewId, choiceKey);
      toast(s.noted(label));
      setAnsweredHere((prev) => new Set(prev).add(reviewId));
      return true;
    } catch (e) {
      if (isStaleReview(e)) stale(reviewId);
      else toast(s.answerFailed);
      return false;
    }
  }, [data, stale, s]);
  /** Rejects on failure so the card can leave its "Saving…" state; the stale case is handled here. */
  const learn = useCallback(async (reviewId: string, choiceKey: string) => {
    try {
      const r = await data.learnFromReview(reviewId, choiceKey);
      toast(r.learned ? s.learned : s.nothingToLearn);
    } catch (e) {
      if (isStaleReview(e)) stale(reviewId);
      else toast(s.learnFailed);
      throw e;
    }
  }, [data, stale, s]);

  return (
    <>
      <div className="mx-auto mb-[18px] grid w-full max-w-[var(--stage-max-w)] grid-cols-[1fr_auto] items-end gap-[34px] max-[960px]:grid-cols-1">
        <div>
          <div data-se="eyebrow" className="mb-2 text-[11.5px] font-[640] tracking-[.012em] text-muted">{s.eyebrow}</div>
          <h1 data-se="hero" className="m-0 max-w-[850px] text-[length:var(--type-hero)] font-[695] leading-[.985] tracking-[-.06em]">
            <HeroLine lead={empty ? s.emptyLead : s.lead} accent={empty ? s.emptyAccent : s.accent} />
          </h1>
          <p data-se="copy" className="mb-0 mt-[var(--rhythm-hero-copy-mt)] max-w-[680px] text-[16px] leading-[1.5] text-muted">
            {empty ? s.emptyCopy : s.copy}
          </p>
        </div>
        <div data-se="chip" className="min-w-[128px] rounded-[18px] border border-line bg-white/63 p-[14px_15px] text-right shadow-[0_6px_20px_rgba(29,32,38,.05)] backdrop-blur-[20px] max-[960px]:hidden">
          <strong className="block text-2xl font-bold leading-none tracking-[-.045em]">{empty ? answeredCount : visible.length}</strong>
          <span className="mt-[7px] block text-[10px] font-[650] uppercase tracking-[.075em] text-muted">{empty ? s.taughtSoFar : s.toReview}</span>
        </div>
      </div>

      {empty ? (
        <section data-se="c1" className="mx-auto w-full max-w-[var(--stage-max-w)] rounded-[30px] border border-line bg-white/80 p-[48px_36px] text-center shadow-card">
          <div className="mx-auto mb-[18px] grid h-[62px] w-[62px] place-items-center rounded-[21px] border border-[rgba(18,133,93,.12)] bg-[linear-gradient(145deg,#edf8f3,#fff)] text-green">
            <svg viewBox="0 0 24 24" className="h-[26px] w-[26px] fill-none stroke-current stroke-[2.2]"><path d="m5 12 4 4L19 6" /></svg>
          </div>
          <h2 className="m-0 text-[30px] tracking-[-.045em]">{s.emptyTitle}</h2>
          <p className="mx-auto mb-0 mt-3 max-w-[560px] text-[14.5px] leading-[1.6] text-muted">
            {s.emptyBody}
          </p>
        </section>
      ) : (
        <div className="mx-auto grid w-full max-w-[var(--stage-max-w)] grid-cols-[1fr_350px] gap-4 max-[960px]:grid-cols-1">
          <div data-se="c1" className="grid content-start gap-[14px]">
            {visible.map((r) => (
              <ReviewCard
                key={r.reviewId}
                item={r}
                active={openId === r.reviewId}
                onOpen={() => setOpenId(openId === r.reviewId ? null : r.reviewId)}
                onAnswer={(key, label) => answer(r.reviewId, key, label)}
                onLearn={(key) => learn(r.reviewId, key)}
                onSettled={() => setSettled((prev) => new Set(prev).add(r.reviewId))}
              />
            ))}
          </div>
          <aside data-se="c2" className="sticky top-[104px] self-start rounded-[24px] border border-line bg-white/88 p-5 shadow-card max-[960px]:static">
            <div className="text-[10px] font-[750] uppercase tracking-[.16em] text-faint">{s.quickContext}</div>
            {!openId && <p className="mb-0 mt-3 text-[13px] leading-[1.5] text-muted">{s.openHint}</p>}
            {openId && !detail && !detailError && <p className="mb-0 mt-3 text-[13px] text-muted">{s.loadingContext}</p>}
            {detailError && <p className="mb-0 mt-3 text-[13px] text-red">{detailError}</p>}
            {detail && <ContextPanel d={detail} />}
          </aside>
        </div>
      )}
    </>
  );
}

function ContextPanel({ d }: { d: ReviewDetail }) {
  const { t, fmt, language } = useT();
  const c = t.review.context;
  const when = (iso: string) => new Date(iso).toLocaleDateString(language === "en" ? "en-GB" : fmt, { day: "numeric", month: "short" });
  return (
    <>
      <h3 className="mb-0 mt-2 text-[18px] tracking-[-.02em]">{d.title}</h3>
      <p className="mb-0 mt-1 text-[12.5px] leading-[1.5] text-muted">{d.summary}</p>
      {d.excerpt && <div className="mt-3 rounded-[13px] bg-paper-2 p-[10px_11px] text-[12px] leading-[1.45] text-ink-2"><b>{c.original}</b><br />&ldquo;{d.excerpt}{d.excerpt.length >= 400 ? "…" : ""}&rdquo;</div>}
      <div className="mt-4 border-t border-line pt-3">
        <div className="text-[10px] font-[800] uppercase tracking-[.14em] text-faint">{c.recentContext}</div>
        {d.thread.length === 0 && d.previous.length === 0 && <p className="mb-0 mt-2 text-[12px] text-muted">{c.noPrevious}</p>}
        {d.thread.map((m) => <div key={m.id} className="mt-2 rounded-[13px] bg-paper-2 p-[9px_11px] text-[12px] leading-[1.45]"><b>{m.sentByMe ? c.you : m.from} · {when(m.receivedAt)}</b><br />{m.subject}</div>)}
        {d.previous.map((m) => <div key={m.id} className="mt-2 rounded-[13px] bg-paper-2 p-[9px_11px] text-[12px] leading-[1.45]"><b>{c.earlier} · {when(m.receivedAt)}</b><br />{m.subject}</div>)}
      </div>
      <a href={d.replyUrl} target="_blank" rel="noreferrer" className="mt-3 block rounded-[14px] bg-ink p-[12px_14px] text-center text-[12.5px] font-[800] text-white no-underline">{c.replyInGmail}</a>
      <a href={d.openOriginalUrl} target="_blank" rel="noreferrer" className="mt-2 block rounded-[14px] border border-line bg-white p-[11px_14px] text-center text-[12.5px] font-[750] text-ink-2 no-underline">{c.openOriginal}</a>
      <a href={d.openOriginalUrl} target="_blank" rel="noreferrer" className="mt-2 block rounded-[14px] border border-line bg-white p-[11px_14px] text-center text-[12.5px] font-[750] text-ink-2 no-underline">{c.viewPrevious}</a>
    </>
  );
}
