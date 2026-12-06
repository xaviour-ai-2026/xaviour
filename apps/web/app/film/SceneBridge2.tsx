/**
 * Film scene — entrance organisation (v5): the field slows, the envelope-X
 * activates, and the viewer SEES Xaviour processing: related messages group,
 * low-value ones recede (never deleted), decisions come forward. Then the one
 * signature moment (312 → 3 need you), three clean decision objects, and a
 * restrained geometry match into the porcelain product ground — no zoom, no flash.
 */
"use client";

import { useTimeline, atLeast } from "./useTimeline";

const PHASES = ["drift", "activate", "organise", "compress", "cards", "match"] as const;
const BEATS = [
  [800, "activate"],
  [1300, "organise"],
  [2900, "compress"],
  [3900, "cards"],
  [4600, "match"],
] as const;

type Role = "decision" | "waiting" | "noise";
/** [x%, y%, width, blur, role] — deterministic field; roles drive where each fragment organises to. */
const FRAGS: Array<[number, number, number, number, Role]> = [
  [30, 24, 140, 2, "decision"], [58, 62, 150, 3, "decision"], [70, 30, 130, 2, "decision"],
  [12, 34, 120, 4, "waiting"], [22, 58, 100, 5, "waiting"], [42, 70, 130, 3, "waiting"],
  [66, 74, 110, 4, "waiting"], [82, 52, 125, 3, "waiting"], [88, 24, 95, 5, "waiting"], [48, 20, 105, 4, "waiting"],
  [6, 18, 90, 6, "noise"], [16, 76, 85, 6, "noise"], [8, 56, 100, 5, "noise"], [26, 12, 80, 6, "noise"],
  [38, 44, 95, 5, "noise"], [54, 38, 85, 6, "noise"], [74, 12, 90, 6, "noise"], [90, 70, 100, 5, "noise"],
  [80, 84, 85, 6, "noise"], [34, 86, 95, 5, "noise"], [60, 88, 80, 6, "noise"], [94, 42, 85, 6, "noise"],
];

/** Where each role settles once Xaviour has understood the field. */
function organisedStyle(role: Role, i: number): React.CSSProperties {
  if (role === "decision") {
    const slot = decisionIndex(i);
    return { left: `${36 + slot * 14}%`, top: "17%", transform: "scale(1.3)", opacity: 1, filter: "blur(0px)", boxShadow: "0 14px 40px rgba(18,101,242,.28)" };
  }
  if (role === "waiting") {
    const k = waitingIndex(i);
    return { left: `${k < 4 ? 8 : 84}%`, top: `${26 + (k % 4) * 9}%`, transform: "scale(.85)", opacity: 0.6, filter: "blur(1px)" };
  }
  const k = noiseIndex(i);
  return { left: `${30 + (k % 6) * 7}%`, top: `${84 + Math.floor(k / 6) * 5}%`, transform: "scale(.5)", opacity: 0.28, filter: "blur(3px)" };
}
const decisionIndex = (i: number) => FRAGS.slice(0, i).filter((f) => f[4] === "decision").length;
const waitingIndex = (i: number) => FRAGS.slice(0, i).filter((f) => f[4] === "waiting").length;
const noiseIndex = (i: number) => FRAGS.slice(0, i).filter((f) => f[4] === "noise").length;

/** Three clean decision objects the forward fragments resolve into. */
const CARDS = [
  { x: 36, name: "Northstar Legal", line: "Two redlines matter" },
  { x: 50, name: "Amara Osei", line: "Thursday 09:30 fits" },
  { x: 64, name: "Lena Fischer", line: "Venue closes Friday" },
];

export function SceneBridge2() {
  const phase = useTimeline(BEATS, "drift");
  const at = (p: (typeof PHASES)[number]) => atLeast(PHASES, phase, p);

  return (
    <div className="relative h-full w-full overflow-hidden">
      {/* The field — every fragment stays visible; organisation, not deletion. */}
      {FRAGS.map(([x, y, w, b, role], i) => (
        <div
          key={i}
          className="absolute rounded-[7px] bg-white/85"
          style={{
            left: `${x}%`, top: `${y}%`, width: w, height: w * 0.3,
            filter: `blur(${b}px)`,
            boxShadow: "0 2px 8px rgba(0,0,0,.35)",
            transition: "all 1.1s var(--spring)",
            transitionDelay: `${(i % 6) * 70}ms`,
            ...(at("organise") ? organisedStyle(role, i) : {}),
            ...(at("cards") && role === "decision" ? { opacity: 0, transform: "scale(1.05)" } : {}),
            ...(at("match") ? { opacity: 0 } : {}),
          }}
        >
          <i className="block h-[26%] w-full rounded-t-[7px] bg-[#3a6fd8]/80" />
        </div>
      ))}

      {/* The approved envelope-X — the mechanism creating order; it never becomes the ending. */}
      <div className="absolute" style={{ left: "50%", top: "42%", width: 470, height: 424, marginLeft: -235, marginTop: -212 }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/brand/mark-on-dark.svg"
          alt=""
          style={{
            width: "100%", height: "100%",
            transition: "opacity .8s ease, transform .8s var(--spring), filter .8s ease",
            opacity: at("match") ? 0 : at("cards") ? 0.14 : at("activate") ? 1 : 0.32,
            transform: `scale(${phase === "organise" || phase === "compress" ? 1.04 : 1})`,
            filter: at("activate") && !at("cards") ? "drop-shadow(0 0 46px rgba(18,101,242,.45))" : "none",
          }}
        />
      </div>

      {/* 312 communications → 3 need you. Nothing in between. */}
      <div className="absolute left-1/2 top-[70%] w-[1400px] -translate-x-1/2 text-center" style={{ opacity: at("match") ? 0 : 1, transition: "opacity .4s ease" }}>
        <div
          className="font-[650] tracking-[-.04em] text-white tabular-nums"
          style={{
            fontSize: 66,
            opacity: at("activate") ? 1 : 0,
            transition: "all .45s var(--spring)",
            ...(at("compress") ? { transform: "scale(.3) translateY(-130px)", opacity: 0, filter: "blur(10px)" } : {}),
          }}
        >
          312<span style={{ marginLeft: 20 }} className="text-[28px] font-[500] text-[rgba(255,255,255,.62)]">communications</span>
        </div>
        {at("compress") && (
          <div className="film-in absolute inset-x-0 top-[-26px] font-[680] tracking-[-.04em] text-white" style={{ fontSize: 128, textShadow: "0 0 60px rgba(18,101,242,.7)" }}>
            3<span style={{ marginLeft: 26 }} className="text-[42px] font-[500] text-[rgba(255,255,255,.72)]">need you</span>
          </div>
        )}
      </div>

      {/* Porcelain ground rises UNDER the cards — the object simply becomes the interface. */}
      <div className="pointer-events-none absolute inset-0 film-light" style={{ opacity: at("match") ? 1 : 0, transition: "opacity .7s ease" }}>
        <div className="film-wash" />
        <div className="grain" />
      </div>

      {/* The three remaining objects resolve into clean Xaviour decision cards. */}
      {at("cards") &&
        CARDS.map((c, i) => {
          const centre = i === 1;
          return (
            <div
              key={c.name}
              className="absolute rounded-[18px] bg-white p-[16px_18px] shadow-[0_24px_70px_rgba(0,0,0,.5)]"
              style={{
                width: 300, marginLeft: -150,
                ...(at("match") && centre ? {} : { left: `${c.x}%`, top: "16%" }),
                // Entrance animation only during the cards beat — at "match" the
                // transition below must own opacity/transform (fill:both would win).
                ...(phase === "cards" ? { animation: `film-rise .7s var(--spring) ${i * 0.12}s both` } : {}),
                transition: "all 1s var(--spring)",
                ...(at("match")
                  ? centre
                    ? { left: "50%", top: "40%", transform: "scale(1.6)", boxShadow: "0 18px 52px rgba(25,29,35,.12)" }
                    : { opacity: 0, transform: `translateX(${i === 0 ? -90 : 90}px) scale(.9)` }
                  : {}),
              }}
            >
              <div className="flex items-center gap-[10px]">
                <i className="h-8 w-8 flex-none rounded-full bg-[linear-gradient(150deg,#3B3B4E,#6D6A8C)]" />
                <div className="min-w-0">
                  <b className="block truncate text-[13px] font-[600] text-ink">{c.name}</b>
                  <span className="block truncate text-[11.5px] text-muted">{c.line}</span>
                </div>
              </div>
              <span className="mt-[12px] inline-grid h-8 place-items-center rounded-[10px] bg-ink px-3 text-[11.5px] font-[500] text-white">Decide</span>
            </div>
          );
        })}

    </div>
  );
}
