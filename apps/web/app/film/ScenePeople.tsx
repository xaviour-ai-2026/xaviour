/**
 * Film scene — People: communication as relationships, not threads. Reuses the
 * real PersonDetail (relationship universe) verbatim; a quiet row of further
 * relationships beneath carries the "this scales" read.
 */
"use client";

import { PersonDetail } from "@/components/spaces/people/PersonDetail";
import { usePortrait } from "./FilmStage";
import { filmPerson, filmPeopleRow, FILM_PEOPLE_META } from "./fixtures-spaces";
import { useTimeline, atLeast } from "./useTimeline";

const PHASES = ["in", "hero", "detail", "row", "hold"] as const;
const BEATS = [
  [500, "hero"],
  [1300, "detail"],
  [3300, "row"],
  [5200, "hold"],
] as const;

const ROW_STATE = ["Waiting on them", "Healthy cadence", "Cooling — worth a nudge"];
const ROW_CLS = ["bg-[#edf4ff] text-[#235bc8]", "bg-green-soft text-green", "bg-amber-soft text-amber"];

export function ScenePeople() {
  const phase = useTimeline(BEATS, "in");
  const pt = usePortrait();
  const W = pt ? "w-[1000px]" : "w-[1240px]";
  const at = (p: (typeof PHASES)[number]) => atLeast(PHASES, phase, p);

  return (
    <div className="relative grid h-full w-full content-center justify-items-center">
      <div className={`${W} ${at("hero") ? "film-in" : "opacity-0"}`}>
        <div className="text-[13px] font-[750] uppercase tracking-[.14em] text-blue">People</div>
        <h1 className="mb-0 mt-3 text-[40px] tracking-[-.045em]">Your work has people. Not threads.</h1>
      </div>

      {/* The real relationship universe, framed for film. */}
      <div className={`mt-[26px] ${W} rounded-[28px] border border-line bg-white p-[8px_34px_18px] shadow-[0_22px_60px_rgba(25,29,35,.09)] ${at("detail") ? "film-in" : "opacity-0"}`}>
        <PersonDetail person={filmPerson} />
      </div>

      {/* Three more relationships — each with its live state, none needing memory. */}
      <div className={`mt-[20px] grid ${W} ${pt ? "grid-cols-1 gap-[12px]" : "grid-cols-3 gap-[14px]"} ${at("row") ? "" : "opacity-0"}`}>
        {filmPeopleRow.map((p, i) => (
          <div key={p.personId} className={at("row") ? (i === 0 ? "film-in" : i === 1 ? "film-in-2" : "film-in-3") : ""}>
            <div className="rounded-[18px] border border-line bg-white/90 p-[16px] shadow-[0_10px_28px_rgba(25,29,35,.06)]">
              <div className="flex items-center gap-[11px]">
                <div className="grid h-10 w-10 place-items-center rounded-full bg-[linear-gradient(150deg,#3B3B4E,#6D6A8C)] text-[13px] font-[600] text-white">{p.initials}</div>
                <div className="min-w-0 flex-1">
                  <b className="block truncate text-[13.5px] font-[600]">{p.name}</b>
                  <span className="block truncate text-[11.5px] text-muted">{FILM_PEOPLE_META[i]}</span>
                </div>
              </div>
              <span className={`mt-3 inline-grid h-[22px] place-items-center rounded-[10px] px-2 text-[10px] font-[700] uppercase tracking-[.06em] ${ROW_CLS[i]}`}>{ROW_STATE[i]}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
