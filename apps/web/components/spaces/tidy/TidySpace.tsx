"use client";

import { useCallback, useState } from "react";
import type { ActivityEvent, TidyJob } from "@xaviour/core/schemas";
import { HeroLine } from "@/components/ui/HeroLine";
import { closeSheet, openSheet } from "@/components/ui/Sheet";
import { toast } from "@/components/ui/Toast";
import type { DataProvider } from "@/lib/data/provider";
import { useData, useProviderQuery } from "@/lib/data/useData";
import { useTidyJob } from "@/lib/data/useTidyJob";
import { useT } from "@/lib/i18n/client";
import { ACTIVITY_KIND, ActivityHistory, timeLabel } from "./ActivityHistory";
import { TidyPlanCard, heldLine, reviewLine } from "./TidyPlanCard";
import { TidyConfirmSheet } from "./TidyConfirmSheet";
import { RecurringNoise } from "./RecurringNoise";

/** The Tidy space (.tidy-layout in the lock): plan left, decide/quiet right, trust bar below. */
export function TidySpace() {
  const data = useData();
  const { t, fmt, language } = useT();
  const s = t.tidy.space, ts = t.tidy.toasts, sh = t.tidy.sheets;
  const n = useCallback((v: number) => v.toLocaleString(fmt), [fmt]);
  const timeFmt = language === "en" ? "en-GB" : fmt; // English keeps its established en-GB clock format
  const plan = useProviderQuery(useCallback((d: DataProvider) => d.getTidyPlan(), []));
  const events = useProviderQuery(useCallback((d: DataProvider) => d.getActivity(), []));
  // Tidy V2: the ONE background job — completion is announced once, unobtrusively.
  const { job, refresh } = useTidyJob(useCallback((j: TidyJob) => {
    // Truthful completion copy: guardrail holds are "protected", only uncertain items need a decision.
    if (j.status === "complete") toast(ts.complete(n(j.moved), [heldLine(j, t, fmt), reviewLine(j, t, fmt)].filter(Boolean).map((l) => `, ${l}`).join("")), 7000);
    else if (j.status === "undone") toast(j.moved > j.restored ? ts.undonePartial(n(j.restored), n(j.moved - j.restored)) : ts.undone(n(j.restored)), 7000);
    // The plan on the card is a snapshot from before the clean-up: re-read it so the numbers stay honest.
    data.invalidate();
  }, [data, t, fmt, n, ts]));

  // Confirmed but not yet reported by the server: the sheet closes at once; the card shows "Starting…".
  const [starting, setStarting] = useState(false);
  const startTidy = useCallback(() => {
    if (!plan) return;
    openSheet({
      title: sh.confirmTitle(n(plan.safeToTidy)),
      subtitle: sh.confirmSubtitle,
      node: (
        <TidyConfirmSheet
          plan={plan}
          onCancel={closeSheet}
          onConfirm={async () => {
            // Dismiss immediately: the start request can wait behind a sync for up to ~30 s, and the
            // card (not the sheet) is the honest place to show that wait. A refused start returns the card.
            closeSheet();
            setStarting(true);
            toast(ts.started);
            try { await data.tidyStartJob(); refresh(); }
            catch (e) { toast(e instanceof Error && /Nothing safe/.test(e.message) ? ts.nothingLeft : ts.startFailed); }
            finally { setStarting(false); }
          }}
        />
      ),
    });
  }, [data, plan, refresh, n, sh, ts]);

  const undoJob = useCallback(async (j: TidyJob) => {
    try { await data.tidyUndoJob(j.jobId); refresh(); toast(ts.restoring); }
    catch (e) { toast(e instanceof Error ? e.message : ts.undoFailed); }
  }, [data, refresh, ts]);

  const undo = useCallback(
    (e: ActivityEvent) => {
      toast(ts.activityUndone(e.itemCount));
      void data.undoActivity(e.activityId);
    },
    [data, ts],
  );

  const openHistory = useCallback(() => {
    openSheet({
      title: sh.historyTitle,
      subtitle: sh.historySubtitle,
      node: <HistorySheet />,
    });
  }, [sh]);

  const openLogic = useCallback(() => {
    openSheet({
      title: sh.logicTitle,
      subtitle: sh.logicSubtitle,
      node: (
        <div>
          <LogicBlock label={sh.ruleLabel} first>{sh.ruleBody}</LogicBlock>
          <LogicBlock label={sh.gateLabel}>{sh.gateBody}</LogicBlock>
          <LogicBlock label={sh.learningLabel}>{sh.learningBody}</LogicBlock>
        </div>
      ),
    });
  }, [sh]);

  const recent = [...(events ?? [])]
    .sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime())
    .slice(0, 3);

  return (
    <>
      <div className="mx-auto grid w-full max-w-[min(1110px,var(--stage-max-w))] grid-cols-[minmax(0,1fr)_330px] items-start gap-[42px] max-[1100px]:grid-cols-1">
        <section className="py-[10px]">
          <div data-se="eyebrow" className="text-[9.5px] font-[760] uppercase tracking-[.15em] text-faint">
            {s.eyebrow}
          </div>
          <h1 data-se="hero" className="mb-0 mt-[17px] text-[length:var(--type-hero)] font-[690] leading-[.96] tracking-[-.062em]">
            <HeroLine lead={s.hero} />
          </h1>
          <p data-se="copy" className="mb-0 mt-[var(--rhythm-hero-copy-mt)] max-w-[650px] text-base leading-[1.58] text-muted">
            {s.copy}
          </p>

          {plan && (
            <div data-se="c1"><TidyPlanCard
              plan={plan}
              job={job}
              onClean={startTidy}
              onUndo={(j) => void undoJob(j)}
              onReviewLogic={openLogic}
              starting={starting}
              onContinuous={async (on) => {
                try { await data.tidySetContinuous(on); toast(on ? ts.continuousOn : ts.continuousOff); }
                catch { toast(ts.changeFailed); }
              }}
            /></div>
          )}
          {plan && plan.recurring.length > 0 && <RecurringNoise items={plan.recurring} />}
        </section>

        <aside data-se="c2" className="grid gap-[14px] pt-[18px] max-[1100px]:grid-cols-2 max-[760px]:grid-cols-1">
          <article className="rounded-[24px] border border-line bg-white/74 p-5 shadow-[0_14px_45px_rgba(25,29,35,.07)] backdrop-blur-[24px]">
            <h3 className="m-0 text-sm">{s.howIDecide}</h3>
            <DecideItem glyph="✦" cls="bg-blue-soft text-blue" title={s.decide.intentTitle}>{s.decide.intentBody}</DecideItem>
            <DecideItem glyph="◈" cls="bg-green-soft text-green" title={s.decide.safeTitle}>{s.decide.safeBody}</DecideItem>
            <DecideItem glyph="●" cls="bg-[rgba(14,16,20,.05)] text-muted" title={s.decide.controlTitle}>{s.decide.controlBody}</DecideItem>
          </article>

          <article className="rounded-[24px] border border-line bg-white/74 p-5 shadow-[0_14px_45px_rgba(25,29,35,.07)] backdrop-blur-[24px]">
            <div className="flex items-center justify-between">
              <h3 className="m-0 text-sm">{s.recentActions}</h3>
              <button
                type="button"
                aria-label={s.openHistoryAria}
                onClick={openHistory}
                className="h-7 w-7 rounded-[9px] border-0 bg-[rgba(14,16,20,.045)] text-muted"
              >
                ↶
              </button>
            </div>
            {recent.map((e) => {
              const kind = ACTIVITY_KIND[e.kind];
              return (
                <div
                  key={e.activityId}
                  className={`mt-2 grid grid-cols-[35px_1fr_auto] items-center gap-[9px] rounded-[14px] border border-line bg-white/70 p-2 ${
                    e.undone ? "opacity-40" : ""
                  }`}
                >
                  <span className={`grid h-[35px] w-[35px] place-items-center rounded-xl text-[13px] ${kind.cls}`}>
                    {kind.glyph}
                  </span>
                  <div className="min-w-0">
                    <strong className="block truncate text-[10.5px]">{e.action}</strong>
                    <small className="mt-[2px] block truncate text-[8.8px] text-muted">{e.reasoning}</small>
                  </div>
                  <div className="text-right">
                    <time className="block text-[8px] text-faint">{timeLabel(e.occurredAt, timeFmt)}</time>
                    {e.undone ? (
                      <span className="mt-[3px] block text-[8.5px] font-[700] text-green">{s.restored}</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => undo(e)}
                        className="mt-[3px] border-0 bg-transparent p-0 text-[8.5px] font-[700] text-blue"
                      >
                        {s.undo}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </article>
        </aside>
      </div>

      <div data-se="c3" className="mx-auto mt-5 grid w-full max-w-[min(1110px,var(--stage-max-w))] grid-cols-[42px_1fr_auto] items-center gap-3 rounded-[21px] border border-line bg-white/69 p-[9px_14px] shadow-[0_10px_35px_rgba(25,29,35,.05)] max-[760px]:grid-cols-[42px_1fr]">
        <span className="grid h-[38px] w-[38px] place-items-center rounded-[13px] bg-blue-soft text-[18px] text-blue">
          ♢
        </span>
        <div>
          <strong className="block text-[11px]">{s.trustTitle}</strong>
          <small className="mt-[3px] block text-[9.5px] text-muted">
            {s.trustSub}
          </small>
        </div>
        <button
          type="button"
          onClick={openHistory}
          className="h-[39px] rounded-[13px] border border-line bg-white px-[13px] text-[10px] font-[650] text-muted max-[760px]:col-span-full"
        >
          {s.viewHistory} <span className="ml-2 text-base">›</span>
        </button>
      </div>
    </>
  );
}

function HistorySheet() {
  const data = useData();
  const events = useProviderQuery(useCallback((d: DataProvider) => d.getActivity(), []));
  const { t } = useT();
  return (
    <ActivityHistory
      events={events ?? []}
      onUndo={(e) => {
        toast(t.tidy.toasts.activityUndone(e.itemCount));
        void data.undoActivity(e.activityId);
      }}
    />
  );
}

function DecideItem({
  glyph,
  cls,
  title,
  children,
}: {
  glyph: string;
  cls: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="mt-[17px] grid grid-cols-[35px_1fr] gap-[11px]">
      <span className={`grid h-[35px] w-[35px] place-items-center rounded-xl text-[13px] ${cls}`}>
        {glyph}
      </span>
      <div>
        <strong className="text-[11.5px]">{title}</strong>
        <p className="mb-0 mt-[3px] text-[10px] leading-[1.45] text-muted">{children}</p>
      </div>
    </div>
  );
}

function LogicBlock({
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
      <div className="mb-[9px] text-[9.5px] font-[750] uppercase tracking-[.09em] text-faint">{label}</div>
      <p className="m-0 text-[13.5px] leading-[1.56] text-ink-2">{children}</p>
    </div>
  );
}
