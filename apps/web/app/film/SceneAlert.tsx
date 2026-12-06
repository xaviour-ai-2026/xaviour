/**
 * Film scene 2 — Proactive Alert (hero behaviour): a calm surface, one alert
 * arrives, the changed detail becomes unmistakable, one action, then it settles.
 * Staged in the Live-Now flyout's exact visual language (fictional flight data).
 */
"use client";

import { useTimeline, atLeast } from "./useTimeline";

const PHASES = ["calm", "arrive", "detail", "action", "confirmed", "settle"] as const;
const BEATS = [
  [1100, "arrive"],
  [2000, "detail"],
  [3100, "action"],
  [3800, "confirmed"],
  [4700, "settle"],
] as const;

export function SceneAlert() {
  const phase = useTimeline(BEATS, "calm");
  const at = (p: (typeof PHASES)[number]) => atLeast(PHASES, phase, p);

  return (
    <div className="relative grid h-full w-full place-items-center">
      {/* Calm working surface: nothing demands attention. */}
      <div className={`absolute left-1/2 top-[200px] -translate-x-1/2 text-center transition-all duration-[600ms] ease-spring ${at("arrive") ? "opacity-40 blur-[2px] scale-[.97]" : "opacity-100"}`}>
        <div className="text-[13px] font-[750] uppercase tracking-[.14em] text-blue">PROACTIVE NOTIFICATIONS</div>
        <h1 className="mb-0 mt-4 text-[54px] tracking-[-.045em]">All quiet.</h1>
        <p className="mb-0 mt-3 text-[17px] text-muted">Xaviour is watching your flights, deliveries and codes.</p>
      </div>

      {/* The alert arrives — subtle, then the useful detail lands with weight. */}
      {at("arrive") && (
        <div className={`w-[720px] rounded-[26px] border border-[rgba(0,0,0,.04)] bg-white p-[30px_34px_28px] shadow-[0_2px_3px_rgba(20,20,30,.05),0_18px_44px_rgba(20,20,30,.10),0_60px_120px_rgba(20,20,30,.10)] ${phase === "settle" ? "film-out" : "film-in"}`}>
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-[11px] font-[760] uppercase tracking-[.1em] text-blue">
                <i className="h-[7px] w-[7px] rounded-full bg-current" style={{ animation: "ping-pulse 1.6s ease-in-out infinite" }} />
                PROACTIVE NOTIFICATION · FLIGHT
              </div>
              <h3 className="mb-0 mt-3 text-[30px] tracking-[-.035em]">Gate changed</h3>
              <p className="mb-0 mt-[7px] text-[15px] leading-[1.5] text-muted">Skyline Air SL 214 · Lisbon → Dublin · From your booking confirmation</p>
            </div>
            <div className="grid h-12 w-12 shrink-0 place-items-center rounded-[16px] bg-blue-soft text-[24px]">✈</div>
          </div>

          {/* The kind-specific line — with the change itself morphing into place. */}
          <div className="mt-[20px] flex items-center gap-4 rounded-[18px] border border-line bg-white p-[18px]">
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-3 text-[26px] font-[650] tracking-[-.02em]">
                <span className={at("detail") ? "film-swap-out text-muted line-through decoration-[rgba(0,0,0,.25)]" : ""}>Gate B14</span>
                {at("detail") && <span className="film-swap-in text-blue">Gate C03</span>}
              </div>
              <span className="mt-[5px] block text-[13.5px] text-muted">Boarding 18:25 · in 42 minutes · Terminal 1</span>
            </div>
            <span className={`shrink-0 rounded-full bg-amber-soft px-3 py-[5px] text-[12px] font-[650] text-amber transition-opacity duration-500 ${at("detail") ? "opacity-100" : "opacity-0"}`}>Changed 2 min ago</span>
          </div>

          {/* One relevant action, then quiet confirmation. */}
          <div className="mt-[20px] flex items-center gap-3">
            {phase !== "confirmed" && phase !== "settle" ? (
              <button type="button" className={`h-11 rounded-xl bg-ink px-[20px] text-[14.5px] font-[500] text-white shadow-[0_1px_2px_rgba(0,0,0,.15)] ${phase === "action" ? "film-glow" : ""}`}>
                Add to today's brief
              </button>
            ) : (
              <span className="film-fade inline-flex items-center gap-[10px] text-[14.5px] text-ink-2">
                <i className="grid h-[26px] w-[26px] place-items-center rounded-full bg-[#E8F4EE] text-[#2E7A5B]">
                  <svg viewBox="0 0 24 24" className="h-[13px] w-[13px] fill-none stroke-current stroke-[2.6]"><path d="M5 12.5l4.5 4.5L19 7" /></svg>
                </i>
                In your brief — Xaviour keeps watching this flight.
              </span>
            )}
            <span className="ml-auto text-[11.5px] text-faint">From the airline's email · nothing sent</span>
          </div>
        </div>
      )}

      {/* After it settles: the surface returns to calm, one small trace remains. */}
      {phase === "settle" && (
        <div className="film-in absolute bottom-[150px] left-1/2 -translate-x-1/2 rounded-full border border-line bg-white/85 px-5 py-[10px] text-[13.5px] text-muted shadow-[0_8px_24px_rgba(20,20,30,.07)] backdrop-blur-[12px]">
          ✈ SL 214 · Gate C03 · boarding in 42 min
        </div>
      )}
    </div>
  );
}
