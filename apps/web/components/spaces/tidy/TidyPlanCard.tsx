"use client";

import { useState } from "react";
import type { TidyJob, TidyPlan } from "@xaviour/core/schemas";
import { isActiveJob } from "@/lib/data/useTidyJob";
import { dict, type Dict } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";

/** Card copy + number formatter, resolved once per render from the user's language. */
type Copy = { c: Dict["tidy"]["card"]; n: (v: number) => string; english: boolean };
function useCopy(): Copy {
  const { t, fmt, language } = useT();
  return { c: t.tidy.card, n: (v: number) => v.toLocaleString(fmt), english: language === "en" };
}

type Props = {
  plan: TidyPlan;
  /** The active or latest background job, if any. */
  job: TidyJob | null | undefined;
  onClean: () => void;
  onUndo: (job: TidyJob) => void;
  onReviewLogic: () => void;
  /** "Keep my inbox tidy" — the one standing decision for NEW safe noise. */
  onContinuous: (on: boolean) => Promise<void>;
  /** The clean-up was confirmed and the server has not reported the job yet (the start can wait behind a sync). */
  starting?: boolean;
};

/**
 * The Tidy card (product pass 2026-09-06): ONE historical clean-up.
 *   Ready to clean — what the engine will archive now, by kind + recurring senders
 *   Protected      — what it leaves alone, by consequence
 *   Clean old noise — one confirmation, the whole eligible set in the background
 * While the clean-up runs the card is the progress surface (handled / archived /
 * protected / need Review); when it finishes, "Inbox cleaned" with one Undo.
 * Below it, "Keep my inbox tidy" switches quiet handling of new noise on.
 */
export function TidyPlanCard({ plan, job, onClean, onUndo, onReviewLogic, onContinuous, starting = false }: Props) {
  const ready = plan.safeToTidy;
  const active = isActiveJob(job);
  const finished = job && !active && job.status !== "cancelled" ? job : null;
  const protectedTotal = plan.protectedGroups.reduce((a, g) => a + g.count, 0);
  const { c, n } = useCopy();

  return (
    <article className="mt-[30px] rounded-[28px] border border-line bg-white/84 p-[18px] shadow-card backdrop-blur-[26px]">
      <header className="flex items-center justify-between gap-[18px] p-[3px_3px_12px]">
        <div className="flex items-center gap-[10px]">
          <span className="text-[17px] text-blue">✦</span>
          <strong className="text-sm">{active || starting ? c.cleaning : finished ? c.cleaned : c.readyToClean}</strong>
        </div>
        <span className="text-[10.5px] text-faint">
          <b className="font-[690] text-muted">{n(plan.itemsUnderstood)}</b>{c.understood}
        </span>
      </header>

      {active && job ? (
        <ProgressBlock job={job} />
      ) : starting ? (
        <StartingBlock ready={ready} />
      ) : finished ? (
        <ResultBlock job={finished} ready={ready} onUndo={onUndo} onClean={onClean} />
      ) : (
        <PlanBlock plan={plan} ready={ready} protectedTotal={protectedTotal} onClean={onClean} onReviewLogic={onReviewLogic} />
      )}

      <ContinuousRow on={plan.continuousTidy} onChange={onContinuous} />
    </article>
  );
}

/** The summary before the one decision: what goes, what stays. */
function PlanBlock({ plan, ready, protectedTotal, onClean, onReviewLogic }: { plan: TidyPlan; ready: number; protectedTotal: number; onClean: () => void; onReviewLogic: () => void }) {
  const recurring = plan.recurring.filter((r) => r.treatment !== "left_alone").length;
  const { c, n, english } = useCopy();
  return (
    <>
      <div className="text-[30px] font-[690] leading-none tracking-[-.04em]">
        {n(ready)} <span className="text-[15px] font-[600] tracking-normal text-muted">{c.oldNoise(ready)}</span>
      </div>
      <p className="mb-0 mt-2 text-[12px] text-muted">
        {ready > 0 ? c.planHint : c.planEmpty}
      </p>

      <div className="mt-4 grid gap-[10px] max-[760px]:grid-cols-1 min-[761px]:grid-cols-2">
        {/* Category labels come from the server in English; Spanish relabels them by key. */}
        <Group title={c.readyToClean} glyph="🧹" rows={[
          ...plan.categories.map((cat) => ({ key: cat.key, label: english ? cat.label : c.categories[cat.key], count: cat.count })),
          ...(recurring > 0 ? [{ key: "recurring", label: c.recurringSenders, count: recurring }] : []),
        ]} empty={c.nothingToClean} />
        <Group title={c.protectedTitle} glyph="🛡" rows={plan.protectedGroups.map((g) => ({ key: g.key, label: english ? g.label : c.protectedGroups[g.key], count: g.count }))} empty={c.nothingProtected} muted />
      </div>

      <footer className="mt-[16px] flex flex-wrap items-center gap-[10px] border-t border-line pt-[16px]">
        <button
          type="button"
          onClick={onClean}
          disabled={ready === 0}
          className="h-[43px] rounded-[14px] border-0 bg-ink px-4 text-[11.5px] font-[680] text-white shadow-[0_8px_20px_rgba(14,16,20,.15)] disabled:opacity-50"
        >
          <span className="mr-[5px]">✦</span> {c.clean}
        </button>
        <button type="button" onClick={onReviewLogic} className="h-[43px] rounded-[14px] border border-line bg-white px-4 text-[11.5px] font-[680] text-muted">
          {c.howIDecide}
        </button>
        <span className="ml-auto text-[9.5px] text-faint max-[960px]:ml-0 max-[960px]:w-full">
          {protectedTotal > 0 ? c.protectedPrefix(n(protectedTotal)) : ""}{c.reversible}
        </span>
      </footer>
    </>
  );
}

function Group({ title, glyph, rows, empty, muted }: { title: string; glyph: string; rows: { key: string; label: string; count: number }[]; empty: string; muted?: boolean }) {
  const { n } = useCopy();
  return (
    <div className={`rounded-[16px] border border-line p-[10px_12px] ${muted ? "bg-[rgba(252,253,251,.5)]" : "bg-[rgba(252,253,251,.74)]"}`}>
      <div className="mb-[6px] text-[10px] font-[760] uppercase tracking-[.12em] text-faint">{glyph} {title}</div>
      {rows.length === 0 ? <p className="mb-0 text-[12px] text-muted">{empty}</p> : (
        <div className="grid gap-[4px]">
          {rows.map((r) => (
            <div key={r.key} className="grid grid-cols-[1fr_auto] items-center text-[12.5px]">
              <span className={muted ? "text-muted" : "text-ink-2"}>{r.label}</span>
              <b className={`font-[690] tabular-nums ${muted ? "text-muted" : ""}`}>{n(r.count)}</b>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Holds by a guardrail (protected / record / current notice / actionable) — never a Review matter. */
export function heldLine(job: TidyJob, t: Dict = dict("en"), fmt = "en-IE"): string | null {
  const held = Math.max(0, job.skipped - job.review);
  return held > 0 ? t.tidy.card.held(held.toLocaleString(fmt)) : null;
}
export function reviewLine(job: TidyJob, t: Dict = dict("en"), fmt = "en-IE"): string | null {
  return job.review > 0 ? t.tidy.card.review(job.review.toLocaleString(fmt)) : null;
}

/**
 * Cleaning… / Restoring… — user-level progress for the WHOLE clean-up:
 * handled = archived + protected + failed over approved. No batch sizes, no restarts.
 */
function ProgressBlock({ job }: { job: TidyJob }) {
  const undoing = job.status === "undoing";
  const { c, n } = useCopy();
  const handled = undoing ? job.restored : job.moved + job.skipped + job.failed;
  const total = undoing ? job.moved : job.approved;
  const pct = total > 0 ? Math.min(100, Math.round((handled / total) * 100)) : 0;
  const held = Math.max(0, job.skipped - job.review);
  const live = [
    c.liveArchived(n(job.moved)),
    held > 0 ? c.liveProtected(n(held)) : null,
    job.review > 0 ? c.liveReview(n(job.review)) : null,
    job.failed > 0 ? c.liveRetrying(n(job.failed)) : null,
  ].filter(Boolean).join(" · ");
  return (
    <div>
      <div className="text-[18px] font-[690] tracking-[-.02em]">{undoing ? c.restoringInbox : c.cleaningInbox}</div>
      <div className="mt-2 text-[13px] text-ink-2">
        <b className="font-[690] tabular-nums">{n(handled)}</b>{c.ofTotal(n(total), undoing)}
      </div>
      <div className="mt-3 h-[6px] overflow-hidden rounded-full bg-[rgba(14,16,20,.07)]" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <div className="h-full rounded-full bg-blue transition-[width] duration-500" style={{ width: `${pct}%` }} />
      </div>
      {!undoing && <p className="mb-0 mt-2 text-[11.5px] tabular-nums text-faint">{live}</p>}
      <p className="mb-0 mt-3 text-[12px] text-muted">{c.keepUsing}</p>
    </div>
  );
}

/** Confirmed, job not yet reported: the sheet is already gone; the card carries the wait instead. */
function StartingBlock({ ready }: { ready: number }) {
  const { c, n } = useCopy();
  return (
    <div>
      <div className="text-[18px] font-[690] tracking-[-.02em]">{c.startingTitle}</div>
      <div className="mt-2 text-[13px] text-ink-2"><b className="font-[690] tabular-nums">0</b>{c.ofTotal(n(ready), false)}</div>
      <div className="mt-3 h-[6px] overflow-hidden rounded-full bg-[rgba(14,16,20,.07)]" role="progressbar" aria-valuenow={0} aria-valuemin={0} aria-valuemax={100}>
        <div className="h-full w-[3%] animate-pulse rounded-full bg-blue" />
      </div>
      <p className="mb-0 mt-3 text-[12px] text-muted">{c.startingHint}</p>
    </div>
  );
}

/** ✓ Inbox cleaned / restored — the honest after-state with ONE Undo. */
function ResultBlock({ job, ready, onUndo, onClean }: { job: TidyJob; ready: number; onUndo: (j: TidyJob) => void; onClean: () => void }) {
  const undone = job.status === "undone";
  const { c, n } = useCopy();
  const { t, fmt } = useT();
  const unrestored = Math.max(0, job.moved - job.restored); // undo failures only — never the forward "couldn't be moved" count
  return (
    <div>
      <div className="text-[18px] font-[690] tracking-[-.02em]">{undone ? (unrestored > 0 ? c.mostlyRestored : c.inboxRestored) : c.inboxCleaned}</div>
      <div className="mt-2 grid gap-[4px] text-[13px] text-ink-2">
        {undone ? (
          <>
            <span><b className="font-[690]">{n(job.restored)}</b>{c.messagesRestored(job.restored)}</span>
            {unrestored > 0 && <span className="text-muted">{c.unrestored(n(unrestored))}</span>}
          </>
        ) : (
          <>
            <span><b className="font-[690]">{n(job.moved)}</b>{c.archived}</span>
            {heldLine(job, t, fmt) && <span className="text-muted">{heldLine(job, t, fmt)}</span>}
            {reviewLine(job, t, fmt) && <span className="text-muted">{reviewLine(job, t, fmt)}</span>}
            {job.failed > 0 && <span className="text-muted">{c.failed(n(job.failed))}</span>}
          </>
        )}
      </div>
      <footer className="mt-[14px] flex flex-wrap items-center gap-[10px] border-t border-line pt-[14px]">
        {((!undone && job.moved > 0) || (undone && unrestored > 0)) && (
          <button type="button" onClick={() => onUndo(job)} className="h-[40px] rounded-[13px] border border-line bg-white px-4 text-[11.5px] font-[680] text-ink-2">
            {undone ? c.undoAgain : c.undoCleanup}
          </button>
        )}
        {ready > 0 && (
          <button type="button" onClick={onClean} className="h-[40px] rounded-[13px] border-0 bg-ink px-4 text-[11.5px] font-[680] text-white">
            {undone ? c.clean : c.cleanNewer(n(ready))}
          </button>
        )}
        <span className="ml-auto text-[9.5px] text-faint">{c.reversible}</span>
      </footer>
    </div>
  );
}

/** "Keep my inbox tidy": new safe noise is filed quietly; uncertain and consequential mail is never touched. */
function ContinuousRow({ on, onChange }: { on: boolean; onChange: (on: boolean) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const { c } = useCopy();
  const toggle = async () => { setBusy(true); try { await onChange(!on); } finally { setBusy(false); } };
  return (
    <div className="mt-[14px] grid grid-cols-[1fr_auto] items-center gap-3 rounded-[16px] border border-line bg-[rgba(252,253,251,.6)] p-[10px_13px]">
      <div>
        <strong className="block text-[12px]">{c.keepTidy}</strong>
        <span className="mt-[2px] block text-[11px] leading-[1.45] text-muted">
          {on ? c.keepTidyOn : c.keepTidyOff}
        </span>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        disabled={busy}
        onClick={() => void toggle()}
        className={`relative h-[26px] w-[46px] rounded-full border-0 transition-colors disabled:opacity-60 ${on ? "bg-blue" : "bg-[rgba(14,16,20,.18)]"}`}
      >
        <span className={`absolute top-[3px] h-[20px] w-[20px] rounded-full bg-white shadow transition-[left] ${on ? "left-[23px]" : "left-[3px]"}`} />
      </button>
    </div>
  );
}
