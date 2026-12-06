/**
 * Film scene 1 — Today. Decision → context → one action → handled.
 * Reuses the real TodayDeck verbatim; the timeline plays the same state
 * transitions TodaySpace would (highlight → confirm → done overlay).
 */
"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { TodayDeck } from "@/components/spaces/today/TodayDeck";
import { usePortrait } from "./FilmStage";
import { filmDecisions, FILM_DONE_MSG } from "./fixtures";
import { useTimeline, atLeast } from "./useTimeline";

const PHASES = ["hero", "card", "evidence", "highlight", "confirm", "hold"] as const;
const BEATS = [
  [900, "card"],
  [2300, "evidence"],
  [3600, "highlight"],
  [4700, "confirm"],
  [5900, "hold"],
] as const;

export function SceneToday() {
  const phase = useTimeline(BEATS, "hero");
  const pt = usePortrait();
  const at = (p: (typeof PHASES)[number]) => atLeast(PHASES, phase, p);
  const zone = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const done = useMemo(
    () => (at("confirm") ? new Map([[filmDecisions[0]!.decisionId, FILM_DONE_MSG]]) : new Map<string, string>()),
    [phase], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const d = filmDecisions[0]!;

  // The deck's first-use drift cue is a product onboarding beat, not a film beat.
  useEffect(() => {
    try { localStorage.setItem("xaviour.deck-cue-learned", "1"); } catch { /* private mode */ }
  }, []);

  // Highlight the card's real primary button (presentation layer only — a ring
  // around the product's own control, then its own press scale on confirm).
  useEffect(() => {
    const btn = zone.current?.querySelector<HTMLButtonElement>("article:not([inert]) button");
    if (!btn) return;
    if (phase === "highlight") btn.classList.add("film-glow");
    if (phase === "confirm") { btn.classList.remove("film-glow"); btn.classList.add("film-press"); }
  }, [phase]);

  return (
    <div className="relative grid h-full w-full content-center">
      {/* Hero: the space's own line, composed for film. */}
      <div className={`${pt ? "px-[70px]" : "px-[160px]"} transition-all duration-[700ms] ease-spring ${at("card") ? "translate-y-0" : "translate-y-[210px]"}`}>
        <div className="film-in text-[13px] font-[750] uppercase tracking-[.14em] text-blue">Today</div>
        <h1 className={`film-in-2 mb-0 mt-4 tracking-[-.045em] transition-all duration-[700ms] ease-spring ${at("card") ? "text-[40px]" : "text-[64px]"}`}>
          {at("confirm") ? "Two decisions left." : "3 decisions need you."}
        </h1>
        <p className={`mb-0 mt-3 text-[17px] text-muted transition-opacity duration-500 ${at("card") ? "opacity-100" : "opacity-0"}`}>
          While you were away, Xaviour read 47 messages. Everything else is handled.
        </p>
      </div>

      {/* The real deck, scaled so the focused card reads at 1080p. */}
      <div className={`mt-[42px] flex items-start justify-center transition-all duration-[700ms] ease-spring ${pt ? "flex-col items-center gap-[280px]" : "gap-[56px]"} ${at("card") ? "opacity-100" : "opacity-0 translate-y-[40px]"}`}>
        <div ref={zone} className={`film-card-zone ${pt ? "w-full" : "w-[850px]"}`}>
          <div className={`mx-auto w-[640px] ${pt ? "scale-[1.45]" : "scale-[1.28]"}`} style={{ transformOrigin: "top center" }}>
          <TodayDeck
            cards={filmDecisions}
            done={done}
            isActive={false}
            index={index}
            onIndex={setIndex}
            onOpen={() => {}}
            onAct={() => {}}
          />
          </div>
        </div>

        {/* Evidence reveal — the recommendation's "why", in the product's Why-sheet language. */}
        <aside className={`${pt ? "w-[880px]" : "w-[380px]"} rounded-[22px] border border-line bg-white p-[24px] shadow-[0_18px_52px_rgba(25,29,35,.09)] ${at("evidence") ? "film-in" : "opacity-0"}`}>
          <div className="text-[10px] font-[750] uppercase tracking-[.09em] text-faint">Why this recommendation</div>
          <div className="mt-4 grid gap-[14px]">
            {d.reasons.map((r) => (
              <div key={r.title} className="grid grid-cols-[27px_1fr] items-start gap-[10px]">
                <div className="grid h-[27px] w-[27px] place-items-center rounded-[9px] bg-green-soft text-green">
                  <svg viewBox="0 0 24 24" className="h-[13px] w-[13px] fill-none stroke-current stroke-2"><path d="m5 12 4 4L19 6" /></svg>
                </div>
                <div>
                  <strong className="block text-[13.5px]">{r.title}</strong>
                  <span className="mt-[3px] block text-[12px] leading-[1.48] text-muted">{r.detail}</span>
                </div>
              </div>
            ))}
          </div>
          <div className="mt-5 border-t border-line pt-4">
            <div className="flex justify-between text-[11.5px] text-muted"><span>Recommendation confidence</span><span>{d.confidence}%</span></div>
            <div className="mt-2 h-[7px] overflow-hidden rounded-full bg-[rgba(14,16,20,.08)]">
              <i className="block h-full rounded-[inherit] bg-blue transition-[width] duration-[900ms] ease-spring" style={{ width: at("evidence") ? `${d.confidence}%` : "0%" }} />
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
