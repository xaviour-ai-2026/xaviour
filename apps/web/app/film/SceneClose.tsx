/**
 * Film scene — brand close (v3): the Ask/product surface gently recedes, the
 * remaining communication objects settle into one ordered row, calm darkness,
 * subtle blue energy converges into the envelope-X, then the question — big —
 * and a substantially larger lockup. Confident final hold, not a credits screen.
 */
"use client";

import { useTimeline, atLeast } from "./useTimeline";
import { usePortrait } from "./FilmStage";

const PHASES = ["recede", "settle", "converge", "mark", "question", "lockup", "cta"] as const;
const BEATS = [
  [700, "settle"],
  [1300, "converge"],
  [1900, "mark"],
  [2700, "question"],
  [4300, "lockup"],
  [5200, "cta"],
] as const;

/** Ordered traces of what Xaviour is holding — they settle, then rest. */
const TRACES = ["262 handled", "47 watched", "3 decided"];

/** Deterministic energy points that converge into the mark. */
const SPARKS: Array<[number, number, number]> = [
  [22, 26, 7], [76, 22, 6], [14, 62, 5], [86, 58, 7], [34, 80, 5], [66, 78, 6], [50, 12, 5], [8, 40, 4], [92, 40, 5],
];

export function SceneClose() {
  const phase = useTimeline(BEATS, "recede");
  const pt = usePortrait();
  const at = (p: (typeof PHASES)[number]) => atLeast(PHASES, phase, p);

  return (
    <div className="relative grid h-full w-full place-items-center overflow-hidden">
      {/* The product surface recedes — a porcelain Ask-like panel settling away. */}
      <div
        className="absolute left-1/2 top-1/2 h-[560px] w-[1000px] rounded-[26px] bg-[#f7f6f3] shadow-[0_40px_140px_rgba(0,0,0,.5)]"
        style={{
          transform: `translate(-50%,-50%) scale(${phase === "recede" ? 1.15 : 0.72})`,
          opacity: phase === "recede" ? 0.95 : 0,
          transition: "transform 1.1s var(--spring), opacity 1s ease",
        }}
      >
        <div className="p-[36px_44px]">
          <div className="flex items-center gap-3 text-[12px] font-[750] uppercase tracking-[.14em] text-[#a2a9b5]">
            <span className="grid h-7 w-7 place-items-center rounded-[9px] bg-[#10141b] text-[13px] text-white">✦</span>
            Ask Xaviour
          </div>
          <i className="mt-6 block h-[16px] w-[52%] rounded bg-[#e2e4ea]" />
          <i className="mt-3 block h-[11px] w-[74%] rounded bg-[#eef0f4]" />
          <i className="mt-2 block h-[11px] w-[63%] rounded bg-[#eef0f4]" />
        </div>
      </div>

      {/* Remaining communication objects settle into one ordered row, then rest. */}
      <div
        className="absolute left-1/2 top-[20%] flex -translate-x-1/2 gap-[16px]"
        style={{
          opacity: at("converge") ? 0 : phase === "recede" ? 0 : 0.85,
          transform: `translateX(-50%) translateY(${at("settle") ? 0 : 18}px)`,
          transition: "all .8s var(--spring)",
        }}
      >
        {TRACES.map((t) => (
          <span key={t} className="rounded-full border border-[rgba(255,255,255,.12)] bg-[rgba(255,255,255,.07)] px-5 py-[9px] text-[15px] text-[rgba(255,255,255,.66)]">{t}</span>
        ))}
      </div>

      {/* Subtle blue energy converging into the mark — restrained, no particle storm. */}
      {SPARKS.map(([x, y, s], i) => (
        <i
          key={i}
          className="absolute rounded-full"
          style={{
            left: `${x}%`, top: `${y}%`, width: s, height: s,
            background: "radial-gradient(circle, rgba(111,157,255,.9), rgba(18,101,242,0))",
            opacity: at("mark") ? 0 : at("converge") ? 0.9 : 0,
            transform: at("mark") ? "translate(0,0)" : undefined,
            ...(at("converge") ? { left: "50%", top: "40%", transitionDelay: `${i * 40}ms` } : {}),
            transition: "all .9s var(--spring), opacity .5s ease",
          }}
        />
      ))}

      {/* The mark, the question, the lockup — with real presence. */}
      <div className="grid justify-items-center">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/brand/mark-on-dark.svg"
          alt=""
          width={pt ? 320 : 260}
          height={pt ? 320 : 260}
          className={at("mark") ? "film-brand" : "opacity-0"}
          style={at("mark") ? { filter: "drop-shadow(0 0 60px rgba(18,101,242,.4))" } : undefined}
        />
        <h1
          className={`mb-0 ${pt ? "mt-[80px] max-w-[880px] text-[74px] leading-[1.12]" : "mt-[54px] max-w-[1560px] text-[68px] leading-[1.06]"} text-center font-[690] tracking-[.025em] text-white ${at("question") ? "film-in" : "opacity-0"}`}
          style={{ textShadow: "0 0 90px rgba(18,101,242,.5)" }}
        >
          HOW MANY HOURS DO YOU WANT BACK?
        </h1>
        <div className={`${pt ? "mt-[90px]" : "mt-[60px]"} grid justify-items-center gap-5 ${at("lockup") ? "film-in" : "opacity-0"}`}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/lockup-os-on-dark.svg" alt="Xaviour — Communication OS" height={68} style={{ height: 68, width: "auto" }} />
          <p className="mb-0 mt-1 text-[24px] text-[rgba(255,255,255,.72)]">Come back to decisions — not an inbox.</p>
        </div>
        <p className={`mb-0 ${pt ? "mt-[46px] text-[20px]" : "mt-[30px] text-[18px]"} font-[600] text-[#6f9dff] ${at("cta") ? "film-in" : "opacity-0"}`}>
          Join Early Access · xaviour.ai
        </p>
      </div>
    </div>
  );
}
