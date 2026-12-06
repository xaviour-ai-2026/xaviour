"use client";

import { useCallback } from "react";
import type { WaitingItem } from "@xaviour/core/schemas";
import { HeroLine } from "@/components/ui/HeroLine";
import { toast } from "@/components/ui/Toast";
import type { DataProvider } from "@/lib/data/provider";
import { useData, useProviderQuery } from "@/lib/data/useData";
import { useT } from "@/lib/i18n/client";
import { PromiseCard } from "./PromiseCard";
import { WatchCard } from "./WatchCard";

const AGING_RANK: Record<WaitingItem["aging"], number> = { overdue: 0, warming: 1, calm: 2 };

export function WaitingSpace() {
  const data = useData();
  const { t } = useT();
  const w = t.waiting.space;
  const items = useProviderQuery(useCallback((d: DataProvider) => d.getWaitingItems(), []));

  const watched = (items ?? []).filter((i) => i.state !== "resolved");
  // A soft-review item that has gone quiet past its review point ranks with "warming" — never as overdue.
  const rank = (i: WaitingItem) => (i.softReview ? (i.softReview.due ? 1 : 2) : AGING_RANK[i.aging]);
  const owed = watched
    .filter((i) => i.direction === "owed_to_you")
    .sort((a, b) => rank(a) - rank(b));
  const youOwe = watched.filter((i) => i.direction === "you_owe");
  const hinges = watched.filter((i) => (i.softReview ? i.softReview.due : i.aging !== "calm") && i.state === "watching").length;

  const approve = (item: WaitingItem, escalation: boolean) => {
    toast(escalation ? w.toastEscalation : w.toastApproved);
    void (escalation ? data.escalate(item.waitingId) : data.sendNudge(item.waitingId));
  };

  return (
    <>
      <div className="mx-auto mb-[var(--rhythm-hero-mb)] grid w-full max-w-[var(--stage-max-w)] grid-cols-[1fr_auto] items-end gap-[34px] max-[960px]:grid-cols-1">
        <div>
          <div data-se="eyebrow" className="mb-2 text-[11.5px] font-[640] tracking-[.012em] text-muted">
            {w.eyebrow}
          </div>
          <h1 data-se="hero" className="m-0 max-w-[850px] text-[length:var(--type-hero)] font-[695] leading-[.985] tracking-[-.06em]">
            <HeroLine
              lead={w.heroLead}
              accent={w.hinges(hinges)}
            />
          </h1>
          <p data-se="copy" className="mb-0 mt-[var(--rhythm-hero-copy-mt)] max-w-[760px] text-[16.5px] leading-[1.56] text-muted">
            {w.copy}
          </p>
        </div>
        <div data-se="chip" className="min-w-[128px] rounded-[18px] border border-line bg-white/63 p-[14px_15px] text-right shadow-[0_6px_20px_rgba(29,32,38,.05)] backdrop-blur-[20px] max-[960px]:hidden">
          <strong className="block text-2xl font-bold leading-none tracking-[-.045em]">
            {watched.length}
          </strong>
          <span className="mt-[7px] block text-[10px] font-[650] uppercase tracking-[.075em] text-muted">
            {w.watchedLabel}
          </span>
        </div>
      </div>

      <div className="mx-auto w-full max-w-[var(--stage-max-w)]">
        <div className="grid grid-cols-[1.16fr_.84fr] gap-[15px] max-[960px]:grid-cols-1">
          <div data-se="c1"><PromiseCard items={owed} onApprove={approve} /></div>
          <div data-se="c2"><WatchCard items={youOwe} onApprove={(i) => approve(i, false)} /></div>
        </div>
        <p data-se="c3" className="mb-0 ml-[2px] mt-4 text-[10.5px] text-faint">
          {w.footer}
        </p>
      </div>
    </>
  );
}
