"use client";

import type { Decision } from "@xaviour/core/schemas";
import { toast } from "@/components/ui/Toast";
import { useT } from "@/lib/i18n/client";

/** Content of the "Why this recommendation" sheet, per the locked design. */
export function WhyContent({ decision: d }: { decision: Decision }) {
  const w = useT().t.today.why;
  return (
    <div>
      <Block label={w.afterApproval} first>
        <p className="m-0 text-[13.5px] leading-[1.56] text-ink-2">{d.recommendedAction.outcome}</p>
      </Block>

      <Block label={w.whySurfaced}>
        <div className="grid gap-[10px]">
          {d.reasons.map((reason) => (
            <div key={reason.title} className="grid grid-cols-[auto_1fr] items-start gap-[10px]">
              <div className="grid h-[27px] w-[27px] place-items-center rounded-[9px] bg-green-soft text-green">
                <svg viewBox="0 0 24 24" className="h-[13px] w-[13px] fill-none stroke-current stroke-2">
                  <path d="m5 12 4 4L19 6" />
                </svg>
              </div>
              <div>
                <strong className="block text-[12.5px]">{reason.title}</strong>
                <span className="mt-[3px] block text-[11.5px] leading-[1.48] text-muted">{reason.detail}</span>
              </div>
            </div>
          ))}
        </div>
      </Block>

      <Block label={w.originalEvidence}>
        <div className="rounded-[17px] border border-line bg-white p-[14px]">
          <div className="flex justify-between text-[9.5px] text-faint">
            <span>{d.person.name}</span>
            <span>{w.threadExcerpt}</span>
          </div>
          <p className="mb-0 mt-3 text-[12.5px] leading-[1.55]">{d.evidenceExcerpt}</p>
          <p className="mb-0 mt-2 text-[10.5px] text-faint">
            {w.restExists}
          </p>
        </div>
      </Block>

      <Block label={w.trust}>
        <div className="flex justify-between text-[11px] text-muted">
          <span>{w.confidence}</span>
          <span>{d.confidence}%</span>
        </div>
        <div className="my-2 h-[7px] overflow-hidden rounded-full bg-[rgba(14,16,20,.08)]">
          <i className="block h-full rounded-[inherit] bg-blue" style={{ width: `${d.confidence}%` }} />
        </div>
        <div className="mt-[13px] flex gap-2">
          <button
            type="button"
            onClick={() => toast(w.correctionCaptured)}
            className="h-[34px] rounded-[10px] border border-line bg-white px-[11px] text-[10.5px] font-[640] text-muted"
          >
            {w.priorityWrong}
          </button>
          <button
            type="button"
            onClick={() => toast(w.rawEvidenceOpened)}
            className="h-[34px] rounded-[10px] border border-line bg-white px-[11px] text-[10.5px] font-[640] text-muted"
          >
            {w.openEvidence}
          </button>
        </div>
      </Block>
    </div>
  );
}

function Block({
  label,
  first,
  children,
}: {
  label: string;
  first?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={first ? "pb-[17px]" : "border-t border-line py-[17px]"}>
      <div className="mb-[9px] text-[9.5px] font-[750] uppercase tracking-[.09em] text-faint">
        {label}
      </div>
      {children}
    </div>
  );
}
