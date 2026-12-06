/**
 * Film scene 3 — Waiting: one commitment, watched; the reply arrives; the state
 * visibly transitions Watching → Reply received. Staged in the PromiseCard's
 * exact visual language (the product removes resolved items, so the on-camera
 * morph is film staging of the same design).
 */
"use client";

import { filmWaiting } from "./fixtures";
import { useTimeline, atLeast } from "./useTimeline";

const PHASES = ["in", "watching", "reply", "received", "hold"] as const;
const BEATS = [
  [800, "watching"],
  [2400, "reply"],
  [3300, "received"],
  [4600, "hold"],
] as const;

export function SceneWaiting() {
  const phase = useTimeline(BEATS, "in");
  const at = (p: (typeof PHASES)[number]) => atLeast(PHASES, phase, p);
  const w = filmWaiting;

  return (
    <div className="relative grid h-full w-full place-items-center">
      <div className="w-[860px]">
        <div className={`mb-[26px] ${phase === "in" ? "opacity-0" : "film-in"}`}>
          <div className="text-[13px] font-[750] uppercase tracking-[.14em] text-blue">Waiting</div>
          <h1 className="mb-0 mt-3 text-[40px] tracking-[-.045em]">
            {at("received") ? "Nothing to chase." : "One promise being watched."}
          </h1>
        </div>

        {/* The commitment card — PromiseCard geometry, scaled for film. */}
        <article className={`rounded-[28px] border border-line bg-white/86 p-[34px] shadow-[0_22px_60px_rgba(25,29,35,.09)] backdrop-blur-[24px] ${phase === "in" ? "opacity-0" : "film-in-2"}`}>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-[11px] font-[750] uppercase tracking-[.085em] text-blue">
              <i className="h-[7px] w-[7px] rounded-full bg-current shadow-[0_0_0_5px_var(--blue-soft)]" />
              Someone owes you
            </div>
            <span className={`grid h-[26px] place-items-center rounded-[12px] px-3 text-[11px] font-[730] uppercase tracking-[.07em] transition-all duration-500 ${at("received") ? "bg-green-soft text-green" : "bg-blue-soft text-blue"}`}>
              {at("received") ? "Reply received" : "Watching"}
            </span>
          </div>

          <h2 className="mb-0 mt-[22px] text-[34px] leading-[1.08] tracking-[-.045em]">
            {at("received") ? (
              <span className="film-fade">Northstar delivered — a day early.</span>
            ) : (
              <>Northstar Legal promised the revised agreement by Friday.</>
            )}
          </h2>
          <p className="mb-0 mt-[13px] text-[16px] leading-[1.58] text-muted">
            {at("received")
              ? "The revised agreement arrived at 16:12. This commitment is closed — nothing was needed from you."
              : w.narrative}
          </p>

          <div className="mt-[26px] grid gap-[15px] border-t border-line pt-5">
            <Step dot="✓" tone="green" title="Request understood" sub={w.subject + " · Northstar Legal"} />
            <Step
              dot={at("received") ? "✓" : "…"}
              tone={at("received") ? "green" : "blue"}
              pop={phase === "received"}
              title={at("received") ? "Reply received · Thursday 16:12" : "Watching for their reply"}
              sub={at("received") ? "“Revised agreement attached.” The thread leaves the watch list." : "Mailbox, shared files and calendar context are being checked."}
            />
            <Step
              dot={at("received") ? "✓" : "28"}
              tone={at("received") ? "green" : "faint"}
              title={at("received") ? "Nudge no longer needed" : "Friday 17:00"}
              sub={at("received") ? "The drafted follow-up was discarded, unsent." : w.nextStep.description}
            />
          </div>
        </article>

        <p className={`mb-0 mt-[22px] text-center text-[15px] text-muted ${at("received") ? "film-in" : "opacity-0"}`}>
          You didn't need to remember it. Xaviour did.
        </p>
      </div>

      {/* The incoming reply — a quiet arrival at the top of the frame. */}
      {phase === "reply" && (
        <div className="film-in absolute top-[120px] left-1/2 flex -translate-x-1/2 items-center gap-3 rounded-[18px] border border-line bg-white px-5 py-[14px] shadow-[0_16px_44px_rgba(20,20,30,.12)]">
          <div className="grid h-9 w-9 place-items-center rounded-full bg-[linear-gradient(150deg,#3B3B4E,#6D6A8C)] text-[13px] font-[600] text-white">NL</div>
          <div>
            <b className="block text-[13.5px] font-[600]">Northstar Legal</b>
            <span className="block text-[12px] text-muted">Revised agreement attached · just now</span>
          </div>
        </div>
      )}
    </div>
  );
}

function Step({ dot, tone, title, sub, pop }: { dot: string; tone: "green" | "blue" | "faint"; title: string; sub: string; pop?: boolean }) {
  const toneCls = tone === "green" ? "bg-green-soft text-green" : tone === "blue" ? "bg-blue-soft text-blue" : "bg-[rgba(14,16,20,.05)] text-muted";
  return (
    <div className="grid grid-cols-[30px_1fr] items-start gap-[12px]">
      <div className={`grid h-[29px] w-[29px] place-items-center rounded-[9px] text-[11px] font-[780] transition-colors duration-500 ${toneCls} ${pop ? "film-step-pop" : ""}`}>{dot}</div>
      <div>
        <strong className="block text-[14px]">{title}</strong>
        <span className="mt-[3px] block text-[12.5px] leading-[1.45] text-muted">{sub}</span>
      </div>
    </div>
  );
}
