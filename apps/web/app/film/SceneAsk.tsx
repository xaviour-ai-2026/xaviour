/**
 * Film scene — Ask Xaviour (v2): the real Ask room, full bleed, exactly as the
 * product presents it — porcelain surface, greeting, suggestion chips, the
 * persistent input, then the ANSWER SURFACE assembling from memory (real
 * AnswerSurface: lead blur-reveal, narrative, object cards, grounded evidence).
 */
"use client";

import { useEffect, useState } from "react";
import { AnswerSurface, ThinkingDots } from "@/components/ask/AskConversation";
import { usePortrait } from "./FilmStage";
import { filmAskExchange } from "./fixtures";
import { useTimeline, atLeast } from "./useTimeline";

const PHASES = ["room", "typing", "thinking", "answer", "hold"] as const;
const BEATS = [
  [900, "typing"],
  [2600, "thinking"],
  [3400, "answer"],
  [6800, "hold"],
] as const;

const QUESTION = filmAskExchange.userText;
const CHIPS = ["What am I waiting on?", "Anything important I missed?", "Who haven't I replied to?"];

/** Eased type-on — a controlled reveal, not keyboard mashing. */
function useTypeOn(active: boolean, text: string): string {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!active) return;
    let i = 0;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      i += 1;
      setN(i);
      if (i >= text.length) return;
      const t = i / text.length;
      timer = setTimeout(tick, Math.round(64 - 44 * Math.min(1, t * 1.6)));
    };
    timer = setTimeout(tick, 140);
    return () => clearTimeout(timer);
  }, [active, text]);
  return text.slice(0, n);
}

export function SceneAsk() {
  const phase = useTimeline(BEATS, "room");
  const at = (p: (typeof PHASES)[number]) => atLeast(PHASES, phase, p);
  const typed = useTypeOn(at("typing") && !at("thinking"), QUESTION);
  const submitted = at("thinking");
  const pt = usePortrait();
  const L = pt ? "left-[64px]" : "left-[120px]";

  return (
    <div className="relative h-full w-full">
      {/* The room's own header line — the ✦ presence, as in the overlay. */}
      <div className={`absolute ${L} top-[64px] flex items-center gap-3 text-[12px] font-[800] uppercase tracking-[.14em] text-[#a2a9b5] ${at("room") ? "film-fade" : ""}`}>
        <span className="grid h-8 w-8 place-items-center rounded-[11px] bg-[#10141b] text-[15px] text-white">✦</span>
        Ask Xaviour
      </div>

      {/* Greeting hero — replaced by the answer surface once the question lands. */}
      {!at("answer") && (
        <div className={`absolute ${L} ${pt ? "top-[260px]" : "top-[200px]"} ${submitted ? "film-out" : "film-in"}`}>
          <h1 className="m-0 max-w-[900px] text-[44px] font-[680] leading-[1.2] tracking-[-.04em] text-[#12151b]">
            Ask about anything Xaviour has seen.
          </h1>
          <p className="prose-narrative m-0 mt-4 !text-[20px] text-ink-2">Your messages, promises, people and calendar — already understood.</p>
        </div>
      )}

      {/* The evolving answer surface — the real component, film-staggered objects. */}
      <div className={`absolute ${pt ? "left-[64px] right-[64px] top-[210px]" : "left-[120px] right-[120px] top-[150px]"}`}>
        {phase === "thinking" && (
          <div className="mt-16">
            <div className="text-[12px] font-[800] uppercase tracking-[.13em] text-[#a2a9b5]">
              You · <span className="normal-case tracking-normal font-[650] text-[#7e8795]">{QUESTION}</span>
            </div>
            <div className="mt-6"><ThinkingDots /></div>
          </div>
        )}
        {at("answer") && (
          <div className="film-ask-objects">
            <AnswerSurface exchange={filmAskExchange} userLabel="You" reduced={false} onRefine={() => {}} />
          </div>
        )}
      </div>

      {/* The persistent input — chips above, textarea bar below, as the product keeps it. */}
      <div className={`absolute left-1/2 -translate-x-1/2 ${pt ? "bottom-[110px] w-[940px]" : "bottom-[70px] w-[1100px]"}`}>
        <div className={`mb-4 flex gap-[10px] transition-opacity duration-500 ${submitted ? "opacity-0" : at("room") ? "opacity-100" : "opacity-0"}`}>
          {CHIPS.map((c) => (
            <span key={c} className="rounded-full border border-[rgba(23,26,33,.08)] bg-white/70 px-4 py-[9px] text-[13.5px] font-[650] text-[#6f7785]">{c}</span>
          ))}
        </div>
        <div className={`flex items-center gap-4 rounded-[20px] border border-[rgba(23,26,33,.08)] bg-white/85 p-[18px_22px] shadow-[0_14px_44px_rgba(37,45,58,.08)] backdrop-blur-[14px] ${at("room") ? "film-in-2" : "opacity-0"}`}>
          <div className="min-h-[26px] flex-1 text-[17px] font-[550] text-[#12151b]">
            {submitted ? <span className="text-[#a3abb7]">Ask a follow-up — the context stays.</span> : typed.length ? (<>{typed}<span className="hero-caret" /></>) : (
              <span className="text-[#a3abb7]">Ask Xaviour anything…</span>
            )}
          </div>
          <span className="grid h-10 w-10 place-items-center rounded-[13px] bg-[#10141b] text-[16px] text-white">✦</span>
        </div>
        <div className="mt-3 text-center text-[12.5px] font-[600] text-[#a3abb7]">Answers come from your own messages, calendar and commitments · ⌘K</div>
      </div>
    </div>
  );
}
