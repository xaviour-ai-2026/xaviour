"use client";

import { useState } from "react";
import type { Decision } from "@xaviour/core/schemas";
import { useT } from "@/lib/i18n/client";

type Props = {
  decision: Decision;
  index: number;
  total: number;
  doneCount: number;
  onDecide: (withKey: string, label: string) => void;
  onWhy: () => void;
  onLater: () => void;
};

/**
 * The Today decision card, rebuilt from the locked design (.focus-card).
 * Enter/leave motion is owned by the surrounding CardTransition.
 */
export function DecisionCard({
  decision: d,
  index,
  total,
  doneCount,
  onDecide,
  onWhy,
  onLater,
}: Props) {
  const [showAlts, setShowAlts] = useState(false);
  const c = useT().t.today.decisionCard;

  return (
    <article className="relative min-h-0 overflow-hidden rounded-[35px] border border-[rgba(14,16,20,.085)] bg-white/89 shadow-card backdrop-blur-[32px] backdrop-saturate-[1.28]">
      <div className="pointer-events-none absolute -top-[170px] left-[45%] h-[310px] w-[540px] bg-[radial-gradient(circle,rgba(18,101,242,.058),transparent_68%)]" />

      <header className="relative z-[2] flex h-[73px] items-center justify-between border-b border-line px-[29px] max-[960px]:px-5">
        <div className="flex min-w-0 items-center gap-[11px]">
          <div className="grid h-[39px] w-[39px] place-items-center rounded-[13px] border border-line bg-[linear-gradient(145deg,#e8ecf1,#fff)] text-xs font-[740] text-ink-2 shadow-[0_3px_9px_rgba(24,27,32,.05)]">
            {d.person.initials}
          </div>
          <div className="min-w-0">
            <strong className="block truncate text-[13.5px] font-bold">{d.person.name}</strong>
            <span className="mt-[2px] block text-[11.5px] text-muted">{d.person.role}</span>
          </div>
        </div>
        <div className="flex items-center gap-2 text-[10.5px] font-[730] uppercase tracking-[.08em] text-amber">
          <i className="h-[7px] w-[7px] rounded-full bg-current shadow-[0_0_0_5px_var(--amber-soft)]" />
          <span>{d.urgency}</span>
        </div>
      </header>

      <div className="relative z-[2] px-[55px] pb-[var(--rhythm-card-pb)] pt-[var(--rhythm-card-pt)] max-[960px]:px-[23px]">
        <div className="mb-[var(--rhythm-block-gap)] flex flex-wrap items-center gap-[10px]">
          {d.workSteps.map((step, i) => (
            <span key={step} className="contents">
              {i > 0 && <span className="h-px w-[22px] bg-line-2" />}
              <span className="flex items-center gap-[7px] text-[10.5px] font-[630] text-muted">
                <svg viewBox="0 0 24 24" className="h-[14px] w-[14px] fill-none stroke-green stroke-2">
                  <path d="m5 12 4 4L19 6" />
                </svg>
                {step}
              </span>
            </span>
          ))}
        </div>

        <div className="mb-[11px] text-[11.5px] font-[660] text-muted">{d.kicker}</div>
        <h2 className="m-0 max-w-[860px] text-[clamp(32px,3.25vw,52px)] font-[675] leading-[1.045] tracking-[-.051em] max-[960px]:text-[32px]">
          {d.headline}
        </h2>
        <p className="mt-4 max-w-[830px] text-[16.5px] leading-[1.56] text-ink-2">{d.narrative}</p>

        <div className="mt-[var(--rhythm-block-gap)] grid grid-cols-[1fr_auto] items-center gap-[18px] rounded-[22px] border border-[rgba(18,101,242,.145)] bg-[linear-gradient(180deg,rgba(18,101,242,.072),rgba(18,101,242,.036))] p-4 max-[960px]:grid-cols-1">
          <div className="pl-[3px]">
            <span className="block text-[9.5px] font-[760] uppercase tracking-[.095em] text-blue">
              {c.recommendedAction}
            </span>
            <strong className="mt-[5px] block text-[15px] font-[710]">{d.recommendedAction.title}</strong>
            <small className="mt-1 block text-[11.5px] leading-[1.4] text-muted">
              {d.recommendedAction.outcome}
            </small>
          </div>
          <button
            type="button"
            onClick={() => onDecide("recommended", d.recommendedAction.title)}
            className="flex h-[49px] min-w-[225px] items-center justify-center gap-[9px] rounded-[15px] border-0 bg-blue text-[13px] font-[710] text-white shadow-[0_11px_25px_rgba(18,101,242,.24),inset_0_1px_0_rgba(255,255,255,.20)] transition-all duration-[220ms] ease-spring hover:-translate-y-px hover:bg-blue-dark max-[960px]:w-full"
          >
            <span>{d.recommendedAction.buttonLabel}</span>
            <kbd className="rounded-md border border-white/22 bg-white/16 px-[6px] py-[3px] text-[9.5px] font-[680]">
              ↵
            </kbd>
          </button>
        </div>

        <div className="mt-[13px] flex items-center justify-between gap-4 max-[960px]:items-start">
          <div className="flex flex-wrap items-center gap-[17px]">
            <button type="button" onClick={() => setShowAlts((s) => !s)} className="border-0 bg-transparent p-0 text-[11.5px] font-[650] text-muted hover:text-ink">
              {showAlts ? c.hideOtherOptions : c.otherOptions}
            </button>
            <button type="button" onClick={onWhy} className="border-0 bg-transparent p-0 text-[11.5px] font-[650] text-muted hover:text-ink">
              {c.whyRecommendation}
            </button>
            <button type="button" onClick={onLater} className="border-0 bg-transparent p-0 text-[11.5px] font-[650] text-muted hover:text-ink">
              {c.decideLater}
            </button>
          </div>
          <div className="text-right text-[10.5px] leading-[1.45] text-faint max-[960px]:hidden">
            <b className="font-[650] text-muted">{c.nothingSends}</b>
            <br />
            {c.reversible}
          </div>
        </div>

        <div
          className={`grid transition-[grid-template-rows] duration-[340ms] ease-spring ${
            showAlts ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
          }`}
        >
          <div className="overflow-hidden">
            <div className="grid grid-cols-2 gap-[10px] pt-[14px] max-[960px]:grid-cols-1">
              {d.alternatives.map((alt) => (
                <button
                  key={alt.key}
                  type="button"
                  onClick={() => onDecide(alt.key, alt.title)}
                  className="rounded-2xl border border-line bg-white/75 p-[14px] text-left transition-all duration-200 ease-spring hover:-translate-y-px hover:border-[rgba(18,101,242,.28)] hover:bg-white"
                >
                  <strong className="block text-xs font-[690]">{alt.title}</strong>
                  <span className="mt-1 block text-[10.5px] leading-[1.45] text-muted">{alt.detail}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      <footer className="relative z-[2] flex h-[55px] items-center justify-between border-t border-line px-[29px] max-[960px]:px-5">
        <div className="flex items-center gap-[11px] text-[10.5px] font-[650] text-muted">
          <span>{c.counter(index + 1, total)}</span>
          <span className="flex gap-[5px]">
            {Array.from({ length: total }, (_, i) => (
              <i
                key={i}
                className={
                  i < doneCount
                    ? "h-[5px] w-[5px] rounded-full bg-green"
                    : i === doneCount
                      ? "h-[5px] w-[18px] rounded-[4px] bg-blue"
                      : "h-[5px] w-[5px] rounded-full bg-[rgba(14,16,20,.13)]"
                }
              />
            ))}
          </span>
        </div>
        <div className="text-[10.5px] text-faint max-[960px]:hidden">
          <b className="font-[650] text-muted">{c.next}</b> {d.nextUp}
        </div>
      </footer>
    </article>
  );
}
