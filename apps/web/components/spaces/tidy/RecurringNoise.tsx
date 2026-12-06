"use client";

import type { RecurringNoise as Row } from "@xaviour/core/schemas";
import { useT } from "@/lib/i18n/client";

const TREATMENT_CLS: Record<Row["treatment"], string> = {
  quietly_filed: "text-green",
  ready: "text-blue",
  left_alone: "text-muted",
};

/**
 * Senders that keep producing noise: historical volume + how Xaviour treats
 * them today. Unsubscribe / Mute are a separate, separately approved task.
 */
export function RecurringNoise({ items }: { items: Row[] }) {
  const { t, fmt } = useT();
  const r0 = t.tidy.recurring;
  return (
    <article className="mt-[18px] rounded-[28px] border border-line bg-white/70 p-[18px] shadow-card backdrop-blur-[26px]">
      <header className="flex items-center justify-between gap-3 p-[3px_3px_10px]">
        <div className="flex items-center gap-[10px]"><span className="text-[17px] text-violet">↻</span><strong className="text-sm">{r0.title}</strong></div>
        <span className="text-[10px] text-faint">{r0.comingSoon}</span>
      </header>
      <div className="grid gap-[6px]">
        {items.map((r) => (
          <div key={r.sender} className="grid grid-cols-[1fr_auto_auto] items-center gap-3 rounded-[14px] border border-line bg-[rgba(252,253,251,.74)] p-[8px_13px] text-[12.5px]">
            <span className="truncate text-ink-2">{r.sender}</span>
            <span className="text-muted tabular-nums">{r0.messages(r.count.toLocaleString(fmt))}</span>
            <span className={`text-[11px] font-[650] ${TREATMENT_CLS[r.treatment]}`}>{r0.treatment[r.treatment]}</span>
          </div>
        ))}
      </div>
    </article>
  );
}
