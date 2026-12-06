"use client";

import type { TodaySummary } from "@xaviour/core/schemas";
import { toast } from "@/components/ui/Toast";
import { useT } from "@/lib/i18n/client";

type Props = {
  summary: TodaySummary;
  decisionsCompleted: number;
  /** Real measured seconds from first opening Today to the last decision. */
  elapsedSeconds: number;
};

/** All-clear state after the last decision (.complete in the locked design). */
export function CompletionCard({ summary, decisionsCompleted, elapsedSeconds }: Props) {
  const c = useT().t.today.completion;
  return (
    <section className="min-h-[460px] rounded-[35px] border border-line bg-white/86 p-[58px_40px] text-center shadow-card">
      <div className="mx-auto mb-[22px] grid h-[68px] w-[68px] place-items-center rounded-[23px] border border-[rgba(18,133,93,.12)] bg-[linear-gradient(145deg,#edf8f3,#fff)] text-green shadow-[0_12px_30px_rgba(18,133,93,.10)]">
        <svg viewBox="0 0 24 24" className="h-[27px] w-[27px] fill-none stroke-current stroke-[2.2]">
          <path d="m5 12 4 4L19 6" />
        </svg>
      </div>
      <h2 className="m-0 text-[45px] tracking-[-.055em]">{c.title}</h2>
      <p className="mx-auto mb-0 mt-[15px] max-w-[620px] text-[16.5px] leading-[1.6] text-muted">
        {c.body}
      </p>
      <div className="mt-[29px] flex flex-wrap justify-center gap-[9px]">
        <Pill n={summary.messagesUnderstood} label={c.messagesUnderstood} />
        <Pill n={decisionsCompleted} label={c.decisionsCompleted} />
        <Pill n={summary.handledQuietly} label={c.handledQuietly} />
        <Pill n={`${elapsedSeconds}s`} label={c.toClearThem} />
        <Pill n={0} label={c.looseEnds} />
      </div>
      <button
        type="button"
        onClick={() => toast(c.closedToast)}
        className="mt-[33px] h-[47px] rounded-[15px] border-0 bg-ink px-[21px] text-[13px] font-[680] text-white shadow-[0_10px_25px_rgba(14,16,20,.15)]"
      >
        {c.close}
      </button>
    </section>
  );
}

function Pill({ n, label }: { n: number | string; label: string }) {
  return (
    <span className="flex h-[38px] items-center gap-[7px] rounded-xl border border-line bg-white/68 px-[13px] text-[11.5px] text-muted">
      <b className="font-bold text-ink">{n}</b> {label}
    </span>
  );
}
