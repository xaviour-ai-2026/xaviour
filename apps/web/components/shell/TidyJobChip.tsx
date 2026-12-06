"use client";

import { isActiveJob, useTidyJob } from "@/lib/data/useTidyJob";
import { useT } from "@/lib/i18n/client";

/**
 * Global progress chip (Tidy V2): visible in the chrome only while a Tidy job
 * is running or restoring, so the user can leave the Tidy space and still see
 * "Tidying · 342 / 1,314". Clicking it returns to Tidy.
 */
export function TidyJobChip({ onOpenTidy }: { onOpenTidy: () => void }) {
  const { job } = useTidyJob();
  const { t, fmt } = useT();
  const c = t.tidy.chip;
  const n = (v: number) => v.toLocaleString(fmt);
  if (!job || !isActiveJob(job)) return null;
  const undoing = job.status === "undoing";
  // Truthful progress (2026-09-06): every id the gate has looked at counts, not only the moved ones.
  const done = undoing ? job.restored : job.moved + job.skipped + job.failed;
  const total = undoing ? job.moved : job.approved;
  return (
    <button
      type="button"
      onClick={onOpenTidy}
      aria-label={c.aria(undoing, done, total)}
      className="mr-2 flex h-[var(--chrome-chip-h)] items-center gap-2 rounded-[13px] border border-line bg-white/62 px-[12px] text-[11px] font-[650] text-ink-2 shadow-[0_1px_2px_rgba(22,24,29,.025)] transition-all duration-[220ms] ease-spring hover:-translate-y-px hover:bg-white"
    >
      <i className="h-2 w-2 animate-pulse rounded-full bg-blue" />
      {undoing ? c.restoring : c.cleaning} · <span className="tabular-nums">{n(done)} / {n(total)}</span>
    </button>
  );
}
