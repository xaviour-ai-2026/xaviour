/**
 * Film scene — Tidy: low-value communication handled quietly and reversibly.
 * Reuses the real TidyPlanCard; the timeline plays the same "Let Xaviour tidy"
 * completion the product performs, row by row, calm and controlled.
 */
"use client";

import { useMemo } from "react";
import { TidyPlanCard } from "@/components/spaces/tidy/TidyPlanCard";
import { filmTidyPlan } from "./fixtures-spaces";
import { useTimeline, atLeast } from "./useTimeline";

const PHASES = ["in", "card", "t1", "t2", "t3", "done", "hold"] as const;
const BEATS = [
  [600, "card"],
  [2200, "t1"],
  [2800, "t2"],
  [3400, "t3"],
  [4400, "done"],
  [5400, "hold"],
] as const;

/** Which safe rows are done at each beat — the card's own styling does the rest. */
const DONE_AT: Record<string, string[]> = {
  t1: ["ft-newsletters"],
  t2: ["ft-newsletters", "ft-receipts"],
  t3: ["ft-newsletters", "ft-receipts", "ft-cc"],
};

export function SceneTidy() {
  const phase = useTimeline(BEATS, "in");
  const at = (p: (typeof PHASES)[number]) => atLeast(PHASES, phase, p);
  const doneIds = at("done") ? DONE_AT.t3! : (DONE_AT[phase] ?? []);
  const plan = useMemo(
    () => ({ ...filmTidyPlan, items: filmTidyPlan.items.map((it) => ({ ...it, done: doneIds!.includes(it.tidyId) })) }),
    [phase], // eslint-disable-line react-hooks/exhaustive-deps
  );

  return (
    <div className="relative grid h-full w-full content-center justify-items-center">
      <div className={`w-[900px] ${phase === "in" ? "opacity-0" : "film-in"}`}>
        <div className="text-[13px] font-[750] uppercase tracking-[.14em] text-blue">Tidy</div>
        <h1 className="mb-0 mt-3 text-[40px] tracking-[-.045em]">
          {at("done") ? "The noise, handled." : "87 items understood while you were away."}
        </h1>
        <p className={`mb-0 mt-3 text-[16px] text-muted transition-opacity duration-500 ${at("card") ? "opacity-100" : "opacity-0"}`}>
          {at("done") ? "Nothing deleted. Everything reversible." : "Most of it never needed you. Xaviour tidies it quietly."}
        </p>
      </div>

      {/* The real tidy plan card, working through itself. */}
      <div className={`mt-[24px] w-[900px] scale-[1.06] ${at("card") ? "film-in-2" : "opacity-0"}`} style={{ transformOrigin: "top center" }}>
        <TidyPlanCard plan={plan} job={null} onClean={() => {}} onUndo={() => {}} onReviewLogic={() => {}} onContinuous={async () => {}} />
      </div>

      <p className={`mb-0 mt-[22px] text-center text-[14.5px] text-muted ${at("done") ? "film-in" : "opacity-0"}`}>
        Always visible · always undoable · never deleted
      </p>
    </div>
  );
}
