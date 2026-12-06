/**
 * Film scene — entrance bridge (v4 polish): picks up from the V2 field footage
 * (dark navy, approved envelope-X centred). The noise collapses INTO the mark,
 * "312 communications" COMPRESSES (no intermediate numbers) into "3 need you",
 * holds, then a REAL decision card grows toward camera and the frame becomes
 * the exact porcelain ground product-shell opens on — no white flash.
 */
"use client";

import { filmDecisions } from "./fixtures";
import { useTimeline, atLeast } from "./useTimeline";

const PHASES = ["field", "compress", "three", "plane", "porcelain"] as const;
const BEATS = [
  [900, "compress"],
  [1400, "three"],
  [2900, "plane"],
  [3800, "porcelain"],
] as const;

/** Fixed fragment layout — deterministic, mirrors the V2 stream lanes. */
const FRAGS: Array<[number, number, number, number]> = [
  [8, 30, 150, 3], [16, 36, 110, 5], [26, 31, 90, 6], [36, 38, 130, 4],
  [64, 33, 120, 4], [74, 37, 100, 6], [84, 31, 150, 3], [92, 36, 90, 6],
  [7, 66, 130, 4], [17, 71, 95, 6], [28, 67, 140, 3], [38, 72, 105, 5],
  [62, 69, 115, 5], [72, 66, 140, 3], [83, 71, 100, 6], [91, 67, 125, 4],
];

export function SceneBridge() {
  const phase = useTimeline(BEATS, "field");
  const at = (p: (typeof PHASES)[number]) => atLeast(PHASES, phase, p);
  const d = filmDecisions[0]!;

  return (
    <div className="relative h-full w-full overflow-hidden">
      {/* Stream fragments — present from frame one for the V2 crossfade, then they collapse into the mark. */}
      {FRAGS.map(([x, y, w, b], i) => (
        <div
          key={i}
          className="absolute rounded-[7px] bg-white/85"
          style={{
            left: `${x}%`, top: `${y}%`, width: w, height: w * 0.32,
            filter: `blur(${b}px)`,
            boxShadow: "0 2px 8px rgba(0,0,0,.35)",
            transition: "all .7s var(--spring)",
            transitionDelay: `${(i % 5) * 50}ms`,
            ...(at("compress") ? { left: "50%", top: "46%", transform: "scale(.05)", opacity: 0 } : {}),
          }}
        >
          <i className="block h-[26%] w-full rounded-t-[7px] bg-[#3a6fd8]/80" />
        </div>
      ))}

      {/* The approved envelope-X — margin-positioned so animated scale can never displace it. */}
      <div className="absolute" style={{ left: "50%", top: "44%", width: 620, height: 560, marginLeft: -310, marginTop: -280 }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/brand/mark-on-dark.svg"
          alt=""
          style={{
            width: "100%", height: "100%",
            transition: "transform .7s var(--spring), opacity .6s ease",
            transform: `scale(${phase === "compress" ? 1.07 : 1})`,
            opacity: at("porcelain") ? 0 : at("plane") ? 0.18 : 1,
          }}
        />
      </div>

      {/* 312 communications → compression → 3 need you. No intermediate numbers. */}
      <div className="absolute left-1/2 top-[71%] w-[1400px] -translate-x-1/2 text-center" style={{ opacity: at("porcelain") ? 0 : 1, transition: "opacity .5s ease" }}>
        {/* The 312 line compresses into the mark rather than counting down. */}
        <div
          className="font-[650] tracking-[-.04em] text-white tabular-nums"
          style={{
            fontSize: 72,
            transition: "all .45s var(--spring)",
            ...(at("compress") ? { transform: "scale(.3) translateY(-140px)", opacity: 0, filter: "blur(10px)" } : {}),
          }}
        >
          312<span style={{ marginLeft: 20 }} className="text-[30px] font-[500] text-[rgba(255,255,255,.62)]">communications</span>
        </div>
        {/* The payoff — big, instant, held. */}
        {at("three") && (
          <div
            className="film-in absolute inset-x-0 top-[-30px] font-[680] tracking-[-.04em] text-white"
            style={{ fontSize: 132, textShadow: "0 0 60px rgba(18,101,242,.7)" }}
          >
            3<span style={{ marginLeft: 26 }} className="text-[44px] font-[500] text-[rgba(255,255,255,.72)]">need you</span>
          </div>
        )}
      </div>

      {/* A REAL decision card grows toward camera — the abstraction becomes the product. */}
      {at("plane") && (
        <div
          className="absolute left-1/2 top-1/2 w-[640px] rounded-[22px] border border-[rgba(0,0,0,.035)] bg-white p-[26px_30px_24px] shadow-[0_40px_140px_rgba(0,0,0,.55)]"
          style={{ transform: "translate(-50%,-50%)", animation: "film-plane 1.6s var(--spring) both" }}
        >
          <header className="mb-[16px] flex items-center gap-[13px]">
            <div className="grid h-10 w-10 flex-none place-items-center rounded-full bg-[linear-gradient(150deg,#3B3B4E,#6D6A8C)] text-[15px] font-[600] text-white">{d.person.initials}</div>
            <div className="min-w-0 flex-1">
              <b className="block truncate text-[15px] font-[600]">{d.person.name}</b>
              <span className="mt-[1px] block truncate text-[12.5px] text-muted">{[d.company, d.kicker].filter(Boolean).join(" · ")}</span>
            </div>
            <span className="inline-flex h-6 flex-none items-center gap-[6px] rounded-full bg-[#EEEDFB] px-[10px] text-[11.5px] font-[500] text-[#4F47D6]"><i className="h-[5px] w-[5px] rounded-full bg-current" />{d.chip?.label}</span>
          </header>
          <p className="m-0 text-[19px] font-[500] leading-[1.35] tracking-[-.015em]">{d.lead}</p>
          <div className="mt-[16px] flex items-start gap-3 rounded-[14px] bg-[linear-gradient(180deg,#F8F8FC,#F3F3FA)] p-[13px_16px]">
            <i className="mt-[1px] grid h-[22px] w-[22px] flex-none place-items-center rounded-[7px] bg-[linear-gradient(150deg,#26263A,#4F47D6)]"><svg viewBox="0 0 24 24" className="h-3 w-3 fill-white"><path d="M12 2l1.8 6.2L20 10l-6.2 1.8L12 18l-1.8-6.2L4 10l6.2-1.8z" /></svg></i>
            <div className="min-w-0"><b className="block text-[14px] font-[600]">{d.recommendedAction.title}</b><p className="mb-0 mt-[2px] text-[13px] leading-[1.45] text-ink-2">{d.recommendedAction.outcome}</p></div>
          </div>
          <div className="mt-[16px] flex items-center gap-[10px]">
            <span className="grid h-10 place-items-center whitespace-nowrap rounded-xl bg-ink px-[18px] text-[14px] font-[500] text-white shadow-[0_1px_2px_rgba(0,0,0,.15)]">{d.primary?.label}</span>
            <span className="grid h-10 place-items-center whitespace-nowrap rounded-xl bg-[rgba(0,0,0,.05)] px-[18px] text-[14px] font-[500]">Later</span>
          </div>
        </div>
      )}

      {/* The porcelain ground product-shell opens on — same wash, same grain. No flat white flash. */}
      <div className="pointer-events-none absolute inset-0 film-light" style={{ opacity: at("porcelain") ? 1 : 0, transition: "opacity .55s ease" }}>
        <div className="film-wash" />
        <div className="grain" />
      </div>
    </div>
  );
}
