/**
 * Film scene — product shell (v2): a calm, static product reveal. The real
 * Topbar at natural scale, the five spaces readable in the real nav, one quiet
 * caption. No zoom, no tab tour, no presentation movement.
 */
"use client";

import { useState } from "react";
import { Topbar } from "@/components/shell/Topbar";
import { type SpaceId } from "@/components/shell/spaces";
import { useTimeline, atLeast } from "./useTimeline";
import { usePortrait } from "./FilmStage";

const PHASES = ["in", "chrome", "caption", "hold"] as const;
const BEATS = [
  [400, "chrome"],
  [1100, "caption"],
  [2600, "hold"],
] as const;

export function SceneShell() {
  const phase = useTimeline(BEATS, "in");
  const pt = usePortrait();
  const at = (p: (typeof PHASES)[number]) => atLeast(PHASES, phase, p);
  const [, setSel] = useState<SpaceId>("today");

  return (
    <div className="relative h-full w-full">
      {/* The real product chrome, 1:1 — the OS simply appears, settled. */}
      <div className={at("chrome") ? "film-fade" : "opacity-0"}>
        <Topbar active="today" onSelect={setSel} />
      </div>

      {/* One quiet caption on the product's own ground. */}
      <div className={`absolute left-1/2 top-[44%] ${pt ? "w-[940px]" : "w-[1100px]"} -translate-x-1/2 -translate-y-1/2 text-center`}>
        <div className={`text-[13px] font-[750] uppercase tracking-[.14em] text-blue ${at("caption") ? "film-in" : "opacity-0"}`}>The Communication OS</div>
        <h1 className={`mb-0 mt-5 text-[58px] tracking-[-.045em] ${at("caption") ? "film-in" : "opacity-0"}`}>Five spaces. One calm system.</h1>
        <p className={`mb-0 mt-4 text-[19px] text-muted ${at("caption") ? "film-in-2" : "opacity-0"}`}>
          Today · Review · Waiting · People · Tidy
        </p>
      </div>
    </div>
  );
}
