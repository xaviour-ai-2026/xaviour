"use client";

import { useState } from "react";
import type { WaitingItem } from "@xaviour/core/schemas";
import { CardTransition } from "@/components/ui/CardTransition";
import type { Dict } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";

function whenLabel(item: WaitingItem, time: Dict["common"]["time"], dateFmt: string): string {
  const at = new Date(item.nextStep.at);
  const today = new Date("2026-07-30T12:00:00Z");
  const days = Math.round((at.getTime() - today.getTime()) / 86_400_000);
  if (days <= 0) return time.today;
  if (days === 1) return time.tomorrow;
  return at.toLocaleDateString(dateFmt, { weekday: "long" });
}

type Props = {
  items: WaitingItem[];
  onApprove: (item: WaitingItem) => void;
};

/** "You owe someone" card (.watch-card in the lock). */
export function WatchCard({ items, onApprove }: Props) {
  const [openId, setOpenId] = useState<string | null>(null);
  const { t, fmt, language } = useT();
  const w = t.waiting.watch;
  const dateFmt = language === "en" ? "en-GB" : fmt; // English keeps its established en-GB weekday format
  const prepared = items.filter((i) => i.state === "watching").length;

  return (
    <aside className="min-h-[330px] rounded-[28px] border border-line bg-white/84 p-[26px] shadow-[0_18px_52px_rgba(25,29,35,.075)] backdrop-blur-[24px]">
      <div className="flex items-center gap-2 text-[10px] font-[750] uppercase tracking-[.085em] text-amber">
        <i className="h-[7px] w-[7px] rounded-full bg-current shadow-[0_0_0_5px_var(--amber-soft)]" />
        {w.eyebrow}
      </div>
      <h2 className="mb-0 mt-[21px] text-[31px] leading-[1.06] tracking-[-.045em]">
        {w.prepared(prepared)}
      </h2>
      <p className="mb-0 mt-[13px] text-[14.5px] leading-[1.58] text-muted">
        {w.copy}
      </p>

      <div className="mt-[21px] grid gap-[10px]">
        {items.map((item) => {
          const acted = item.state !== "watching";
          const open = openId === item.waitingId;
          return (
            <CardTransition key={item.waitingId} transitionKey={`${item.waitingId}-${item.state}`}>
              <div className="rounded-[17px] border border-line bg-white p-[14px]">
                <div className="flex justify-between gap-3">
                  <strong className="text-[12.5px]">
                    {item.counterpart.name.split(" ")[0]} · {item.subject}
                  </strong>
                  <em className="text-[9.5px] font-[730] uppercase not-italic tracking-[.07em] text-amber">
                    {acted ? w.queued : whenLabel(item, t.common.time, dateFmt)}
                  </em>
                </div>
                <p className="mb-0 mt-[5px] text-[11px] leading-[1.45] text-muted">{item.narrative}</p>
                {!acted && (
                  <>
                    <button
                      type="button"
                      onClick={() => setOpenId(open ? null : item.waitingId)}
                      className="mt-2 border-0 bg-transparent p-0 text-[10.5px] font-[650] text-muted hover:text-ink"
                    >
                      {open ? w.hideDraft : w.viewDraft}
                    </button>
                    <div
                      className={`grid transition-[grid-template-rows] duration-[340ms] ease-spring ${
                        open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
                      }`}
                    >
                      <div className="overflow-hidden">
                        <blockquote className="mx-0 mb-0 mt-2 rounded-xl border border-line bg-paper-2 p-3 text-[11.5px] leading-[1.5] text-ink-2">
                          {item.draftedNudge}
                        </blockquote>
                        <button
                          type="button"
                          onClick={() => onApprove(item)}
                          className="mt-2 h-[34px] rounded-[11px] border-0 bg-ink px-3 text-[10.5px] font-[670] text-white"
                        >
                          {w.sendConfirmation}
                        </button>
                      </div>
                    </div>
                  </>
                )}
                {acted && (
                  <p className="mb-0 mt-2 text-[10.5px] text-muted">
                    {w.queuedNote}
                  </p>
                )}
              </div>
            </CardTransition>
          );
        })}
      </div>
    </aside>
  );
}
