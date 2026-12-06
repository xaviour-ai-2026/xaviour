"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Decision } from "@xaviour/core/schemas";
import { subscribePanels } from "@/components/ui/panelState";
import { useT } from "@/lib/i18n/client";
import { dict, type Dict, type Language } from "@/lib/i18n";

type Props = {
  cards: Decision[];
  /** decisionId → outcome line while the card plays its brief completion transition, just before it leaves the deck. */
  done: Map<string, string>;
  /** Cards whose lifecycle mutation is in flight — buttons disabled, no double-submit. */
  busy?: Set<string>;
  /** Today is the visible space — keyboard shortcuts attach only then. */
  isActive: boolean;
  index: number;
  onIndex: (i: number) => void;
  onOpen: (d: Decision, mode: "brief" | "draft") => void;
  onAct: (d: Decision, which: "primary" | "secondary") => void;
};

/** First-use movement-cue memory — lightweight UI state only, never a decision-memory rule. */
const CUE_KEY = "xaviour.deck-cue-learned";
function cueLearned(): boolean {
  try { return localStorage.getItem(CUE_KEY) === "1"; } catch { return true; }
}
function markCueLearned(): void {
  try { localStorage.setItem(CUE_KEY, "1"); } catch { /* private mode */ }
}

/**
 * Today v7 deck (locked): one focused decision, neighbours peek at the edges
 * and ARE the navigation (click a peek, drag/swipe, ← →). One spring drives
 * position; passive dots below. The card is compact by design: header → lead
 * → context → recommendation → primary · secondary · quiet More.
 */
export function TodayDeck({ cards, done, busy, isActive, index, onIndex, onOpen, onAct }: Props) {
  const deckRef = useRef<HTMLDivElement>(null);
  const { t, fmt, language } = useT();
  const dk = t.today.deck;
  const [x, setX] = useState(index); // fractional position, springs toward index
  const pos = useRef({ x: index, v: 0, raf: 0 });
  // Cards leaving / reordering: anchor on the FOCUSED CARD'S ID, not its slot.
  //  · still present → follow it (index and position move together, no motion);
  //  · gone, with a next card at this slot → that card starts one slot to the
  //    right (x = index − 1) and springs in;
  //  · gone, and it was the last → the previous card springs in from the left.
  const prevIds = useRef<string[]>(cards.map((c) => c.decisionId));
  const [kick, setKick] = useState(0); // restarts the spring when x moves without an index change
  useEffect(() => {
    const ids = cards.map((c) => c.decisionId);
    const focusedId = prevIds.current[index];
    prevIds.current = ids;
    if (ids.length === 0 || focusedId === undefined) return;
    const at = ids.indexOf(focusedId);
    if (at === index) return;
    // Moved LEFT (a card before it left): follow it, no motion. Moved RIGHT only
    // happens when it was deferred to the back → treat like "gone", the next card takes the slot.
    if (at >= 0 && at < index) { pos.current.x += at - index; setX(pos.current.x); onIndex(at); return; }
    if (index < ids.length) { pos.current.x -= 1; setX(pos.current.x); }
    setKick((k) => k + 1); // (last card gone: TodaySpace clamps index; the spring travels there from the old slot)
  }, [cards, index, onIndex]);
  const drag = useRef<{ id: number; x0: number; y0: number; start: number; t: number; vx: number; moved: boolean } | null>(null);
  const [width, setWidth] = useState(600);
  const reduced = useMemo(() => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches, []);

  useEffect(() => {
    const el = deckRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.min(600, el.clientWidth - 8)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const GAP = width + 28;

  // Spring toward the target index (v7 constants), reduced-motion snaps.
  useEffect(() => {
    cancelAnimationFrame(pos.current.raf);
    // Reduced motion, or a hidden tab (rAF paused) → snap instead of spring.
    if (reduced || document.visibilityState === "hidden") { pos.current.x = index; pos.current.v = 0; setX(index); return; }
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(0.032, (now - last) / 1000); last = now;
      const k = 170, c = 2 * Math.sqrt(k) * 0.92;
      const a = -k * (pos.current.x - index) - c * pos.current.v;
      pos.current.v += a * dt; pos.current.x += pos.current.v * dt;
      if (Math.abs(pos.current.x - index) < 0.0008 && Math.abs(pos.current.v) < 0.008) { pos.current.x = index; pos.current.v = 0; setX(index); return; }
      setX(pos.current.x); pos.current.raf = requestAnimationFrame(step);
    };
    pos.current.raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(pos.current.raf);
  }, [index, reduced, kick]);

  const go = useCallback((i: number) => { markCueLearned(); onIndex(Math.max(0, Math.min(cards.length - 1, i))); }, [cards.length, onIndex]);

  // First-use movement cue: once per browser, ~1.6s after the deck settles, the
  // focused card drifts a few dozen px toward the next peek and springs back —
  // "there are more beside this one". Any swipe/arrow/peek click marks the
  // gesture learned (localStorage) and the cue never shows again. Skipped under
  // reduced motion, with a single card, or while Today isn't the visible space.
  useEffect(() => {
    if (reduced || !isActive || cards.length < 2 || cueLearned()) return;
    const t = setTimeout(() => {
      // A hidden tab can't play the cue (the spring snaps there) — keep the one-shot for a visible visit.
      if (cueLearned() || drag.current || document.visibilityState === "hidden") return;
      pos.current.v = 1.5; // ~17px drift toward the next card; the spring returns it in ~450ms
      setKick((k) => k + 1);
      try { localStorage.setItem(CUE_KEY, "1"); } catch { /* private mode */ }
    }, 1600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reduced, isActive, cards.length >= 2]);

  // Pointer drag: 1:1 tracking, ~10px commit, rubber-band at the ends, clamped release velocity.
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button,a")) return;
    drag.current = { id: e.pointerId, x0: e.clientX, y0: e.clientY, start: pos.current.x, t: performance.now(), vx: 0, moved: false };
    cancelAnimationFrame(pos.current.raf);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current; if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x0;
    if (!d.moved) { if (Math.abs(dx) < 10) return; if (Math.abs(e.clientY - d.y0) > Math.abs(dx)) { drag.current = null; return; } d.moved = true; markCueLearned(); deckRef.current?.setPointerCapture(e.pointerId); }
    let nx = d.start - dx / GAP; const n = cards.length - 1;
    if (nx < 0) nx = nx / (1 - nx * 3); if (nx > n) nx = n + (nx - n) / (1 + (nx - n) * 3);
    const now = performance.now(); d.vx = (nx - pos.current.x) / Math.max(0.001, (now - d.t) / 1000); d.t = now;
    pos.current.x = nx; setX(nx);
  };
  const endDrag = () => {
    const d = drag.current; if (!d) return; drag.current = null;
    if (!d.moved) return;
    const vx = Math.max(-5, Math.min(5, d.vx)); pos.current.v = vx;
    go(Math.round(pos.current.x + vx * 0.12));
    suppressClick.current = true; setTimeout(() => (suppressClick.current = false), 0);
  };
  const suppressClick = useRef(false);

  // Any sheet / calendar drawer / signal flyout open? (shared panel bus — the
  // Sheet's role=dialog node is always mounted, so DOM sniffing would misread it.)
  const [panelOpen, setPanelOpenState] = useState(false);
  useEffect(() => subscribePanels(setPanelOpenState), []);

  // Keyboard: arrows move, Enter = primary (Focus handles Escape itself). Only
  // while Today is the active space, never under an overlay, and never when a
  // focused button/link would activate itself (Later, More, Undo, nav tabs…).
  useEffect(() => {
    if (!isActive || panelOpen) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.matches("input,textarea,[contenteditable=true]")) return;
      if (document.querySelector("[data-focus-open],[data-overlay-open]")) return;
      if (e.key === "ArrowRight") { e.preventDefault(); go(index + 1); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); go(index - 1); }
      else if (e.key === "Enter") {
        if (t.closest("button,a,[role=button]")) return;
        const c = cards[index];
        if (c && !done.has(c.decisionId) && !busy?.has(c.decisionId)) { e.preventDefault(); onAct(c, "primary"); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isActive, panelOpen, cards, index, done, busy, go, onAct]);

  return (
    <div className="mx-auto w-full max-w-[1080px]">
      <div
        ref={deckRef}
        className={`relative h-[400px] w-full select-none touch-pan-y ${drag.current?.moved ? "cursor-grabbing" : ""}`}
        aria-roledescription="carousel"
        aria-label={dk.ariaLabel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        {/* Side arrows: a plain, visible "there's another one this way" — shown only where a card exists. Same go() as the keys/swipe. */}
        {index > 0 && (
          <button type="button" aria-label={dk.previous} onClick={() => go(index - 1)} className="absolute top-1/2 z-[30] grid h-11 w-11 -translate-y-1/2 place-items-center rounded-full border border-line bg-white/90 text-ink-2 shadow-[0_2px_10px_rgba(20,20,30,.10)] backdrop-blur-[10px] transition-all duration-[180ms] hover:bg-white hover:text-ink hover:-translate-x-[2px] hover:-translate-y-1/2" style={{ left: `calc(50% - ${width / 2}px - 58px)` }}>
            <svg viewBox="0 0 24 24" className="h-[18px] w-[18px] fill-none stroke-current stroke-[2.2]"><path d="M15 6l-6 6 6 6" /></svg>
          </button>
        )}
        {index < cards.length - 1 && (
          <button type="button" aria-label={dk.next} onClick={() => go(index + 1)} className="absolute top-1/2 z-[30] grid h-11 w-11 -translate-y-1/2 place-items-center rounded-full border border-line bg-white/90 text-ink-2 shadow-[0_2px_10px_rgba(20,20,30,.10)] backdrop-blur-[10px] transition-all duration-[180ms] hover:bg-white hover:text-ink hover:translate-x-[2px] hover:-translate-y-1/2" style={{ left: `calc(50% + ${width / 2}px + 14px)` }}>
            <svg viewBox="0 0 24 24" className="h-[18px] w-[18px] fill-none stroke-current stroke-[2.2]"><path d="M9 6l6 6-6 6" /></svg>
          </button>
        )}
        {cards.map((c, idx) => {
          const d = idx - x, ad = Math.min(Math.abs(d), 2.2);
          const peek = Math.abs(d) > 0.5;
          if (ad >= 2.2) return null;
          const doneMsg = done.get(c.decisionId);
          return (
            <div
              key={c.decisionId}
              className={`absolute left-1/2 top-0 will-change-transform ${peek ? "cursor-pointer" : ""}`}
              style={{ width, marginLeft: -width / 2, transform: `translate3d(${d * GAP}px,${ad * 10}px,0) scale(${1 - ad * 0.07})`, opacity: Math.max(0, 1 - ad * 0.55), zIndex: 10 - Math.round(ad * 2), transformOrigin: "50% 60%" }}
              aria-hidden={peek}
              onClick={(e) => {
                if (suppressClick.current) return;
                if (peek) { go(idx); return; }
                if ((e.target as HTMLElement).closest("button,a")) return;
                if (!doneMsg) onOpen(c, "brief");
              }}
            >
              {/* Peeks are navigation only: inert removes their buttons from tab order and hit-testing (the wrapper's click still navigates). */}
              <article inert={peek} className={`relative rounded-[22px] border border-[rgba(0,0,0,.035)] bg-white p-[26px_30px_24px] transition-shadow ${peek ? "shadow-[0_1px_2px_rgba(20,20,30,.04),0_8px_24px_rgba(20,20,30,.05)]" : "shadow-[0_1px_2px_rgba(20,20,30,.05),0_12px_32px_rgba(20,20,30,.08),0_40px_90px_rgba(20,20,30,.08)] cursor-pointer"}`}>
                {peek && <div className="pointer-events-none absolute inset-0 rounded-[22px] bg-[rgba(247,246,243,.5)]" />}
                <div className={`transition-all ${doneMsg ? "pointer-events-none -translate-y-[6px] opacity-0" : ""}`}>
                  <header className="mb-[16px] flex items-center gap-[13px]">
                    <div className="grid h-10 w-10 flex-none place-items-center rounded-full bg-[linear-gradient(150deg,#3B3B4E,#6D6A8C)] text-[15px] font-[600] text-white">{c.person.initials}</div>
                    <div className="min-w-0 flex-1">
                      <b className="block truncate text-[15px] font-[600]">{c.person.name}</b>
                      <span className="mt-[1px] block truncate text-[12.5px] text-muted">{[c.company, c.kicker, whenLabel(c.sourceRef.receivedAt, t, fmt, language)].filter(Boolean).join(" · ")}</span>
                    </div>
                    {c.chip && (
                      <span className={`inline-flex h-6 flex-none items-center gap-[6px] rounded-full px-[10px] text-[11.5px] font-[500] ${c.chip.tone === "now" ? "bg-[#FBEFE9] text-[#B4552F]" : c.chip.tone === "soon" ? "bg-[#EEEDFB] text-[#4F47D6]" : "bg-[#E8F4EE] text-[#2E7A5B]"}`}>
                        <i className="h-[5px] w-[5px] rounded-full bg-current" />{c.chip.label}
                      </span>
                    )}
                  </header>
                  <p className="m-0 text-[19px] font-[500] leading-[1.35] tracking-[-.015em]">{c.lead ?? c.headline}</p>
                  <p className="mb-0 mt-2 text-[14px] leading-[1.5] text-ink-2">{c.context ?? c.narrative}</p>
                  <div className="mt-[16px] flex items-start gap-3 rounded-[14px] bg-[linear-gradient(180deg,#F8F8FC,#F3F3FA)] p-[13px_16px]">
                    <i className="mt-[1px] grid h-[22px] w-[22px] flex-none place-items-center rounded-[7px] bg-[linear-gradient(150deg,#26263A,#4F47D6)]"><svg viewBox="0 0 24 24" className="h-3 w-3 fill-white"><path d="M12 2l1.8 6.2L20 10l-6.2 1.8L12 18l-1.8-6.2L4 10l6.2-1.8z" /></svg></i>
                    <div className="min-w-0"><b className="block text-[14px] font-[600]">{c.recommendedAction.title}</b><p className="mb-0 mt-[2px] text-[13px] leading-[1.45] text-ink-2">{c.primary?.outcome ?? c.recommendedAction.outcome}</p></div>
                  </div>
                  <div className="mt-[16px] flex items-center gap-[10px]">
                    <button type="button" disabled={busy?.has(c.decisionId)} aria-busy={busy?.has(c.decisionId)} onClick={() => onAct(c, "primary")} className="h-10 whitespace-nowrap rounded-xl bg-ink px-[18px] text-[14px] font-[500] text-white shadow-[0_1px_2px_rgba(0,0,0,.15)] transition-transform active:scale-[.97] disabled:opacity-60">{c.primary?.label ?? c.recommendedAction.buttonLabel}</button>
                    <button type="button" disabled={busy?.has(c.decisionId)} onClick={() => (c.hasDraft && c.secondary?.key === "draft" ? onOpen(c, "draft") : onAct(c, "secondary"))} className="h-10 whitespace-nowrap rounded-xl bg-[rgba(0,0,0,.05)] px-[18px] text-[14px] font-[500] transition-transform active:scale-[.97] hover:bg-[rgba(0,0,0,.08)] disabled:opacity-60">{c.secondary?.label ?? c.alternatives[0]?.title ?? t.common.actions.later}</button>
                    <button type="button" onClick={() => onOpen(c, "brief")} className="ml-auto inline-flex h-10 items-center gap-[5px] px-[6px] text-[13px] text-muted hover:text-ink">{dk.more} <svg viewBox="0 0 24 24" className="h-3 w-3 fill-none stroke-current stroke-[2.2]"><path d="M9 6l6 6-6 6" /></svg></button>
                  </div>
                </div>
                {doneMsg && (
                  <div className="absolute inset-0 flex items-center justify-center gap-3 px-[30px] text-center text-[15px] text-ink-2">
                    <i className="grid h-[26px] w-[26px] flex-none place-items-center rounded-full bg-[#E8F4EE] text-[#2E7A5B]"><svg viewBox="0 0 24 24" className="h-[13px] w-[13px] fill-none stroke-current stroke-[2.6]"><path d="M5 12.5l4.5 4.5L19 7" /></svg></i>
                    <span>{doneMsg}</span>
                  </div>
                )}
              </article>
            </div>
          );
        })}
      </div>
      <div className="mt-[10px] flex h-[6px] justify-center gap-[6px]" aria-hidden>
        {cards.map((c, k) => (
          <i key={c.decisionId} className={`h-[6px] rounded-[3px] transition-all ${k === index ? "w-[18px] bg-ink-2 opacity-100" : done.has(c.decisionId) ? "w-[6px] bg-[#2E7A5B] opacity-60" : "w-[6px] bg-faint opacity-45"}`} />
        ))}
      </div>
      <p className="mb-0 mt-[12px] flex items-center justify-center gap-[7px] text-center text-[13px] text-muted">
        {dk.hintBefore}
        <kbd className="inline-grid h-[22px] min-w-[22px] place-items-center rounded-[6px] border border-line bg-white px-[5px] text-[12px] font-[600] text-ink-2 shadow-[0_1px_1px_rgba(22,24,29,.05)]">←</kbd>
        <kbd className="inline-grid h-[22px] min-w-[22px] place-items-center rounded-[6px] border border-line bg-white px-[5px] text-[12px] font-[600] text-ink-2 shadow-[0_1px_1px_rgba(22,24,29,.05)]">→</kbd>
        {dk.hintAfter}
      </p>
    </div>
  );
}

/** Card-header time; English keeps its en-GB short date, other languages use the resolved Intl locale. */
function whenLabel(iso: string, tr: Dict = dict("en"), fmt = "en-IE", language: Language = "en"): string {
  const dk = tr.today.deck;
  const d = new Date(iso), now = new Date();
  const same = d.toDateString() === now.toDateString();
  const yday = new Date(now.getTime() - 864e5).toDateString() === d.toDateString();
  const t = d.toLocaleTimeString(fmt, { hour: "2-digit", minute: "2-digit" });
  if (same) return dk.atToday(t);
  if (yday) return dk.yesterdayAt(t);
  const days = Math.floor((now.getTime() - d.getTime()) / 864e5);
  return days < 7 ? dk.daysAgo(days) : d.toLocaleDateString(language === "en" ? "en-GB" : fmt, { day: "numeric", month: "short" });
}
