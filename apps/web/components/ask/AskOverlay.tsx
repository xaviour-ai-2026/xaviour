"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AskExchange, AskPeek, Person } from "@xaviour/core/schemas";
import { HeroLine } from "@/components/ui/HeroLine";
import { closeSheet } from "@/components/ui/Sheet";
import { EntranceScope, motionForced } from "@/components/ui/SpaceEntrance";
import type { DataProvider } from "@/lib/data/provider";
import { useData, useProviderQuery } from "@/lib/data/useData";
import { useT } from "@/lib/i18n/client";
import { Orbit, orbit } from "@/lib/orbit/useOrbit";
import { AnswerSurface, HistoryStrip, PeekPanel, contextLabel, suggestedPrompts } from "./AskConversation";

/** Module bus: the dock orb and People "Ask Xaviour" actions open the overlay. */
let openFn: ((prefill?: string) => void) | null = null;
export function toggleAsk(prefill?: string) {
  openFn?.(prefill);
}

const MENTION_RE = /@([A-Za-z]*)$/;
const THINK_MS = 720; // prototype's pause before the reply focuses in
const REVEAL_STAGGER_MS = 110; // must match AskConversation's headline cadence
const REVEAL_CAP_MS = 3000;

/**
 * Ask Xaviour — the V5 narrative surface (prototypes/xaviour-compose-v5.html):
 * a full reading canvas, not a chat. The Xaviour Orbit sits at the head of the
 * column and IS the state — listening while you type, thinking while the
 * request is in flight, speaking word by word as the answer reveals, and
 * forming a "?" whenever Xaviour is the one asking. Below it, the composer is
 * a writing line, not a bubble. The overlay is a room, not a veil: its
 * background is opaque, so nothing of the app shows through.
 */
export function AskOverlay() {
  const data = useData();
  const { t: dt } = useT();
  const tx = dt.ask.overlay;
  const decisions = useProviderQuery(useCallback((d: DataProvider) => d.getDecisions(), []));
  const people = useProviderQuery(useCallback((d: DataProvider) => d.getPeople(), []));
  const user = useProviderQuery(useCallback((d: DataProvider) => d.getUser(), []));

  const [open, setOpen] = useState(false);
  const [exchanges, setExchanges] = useState<AskExchange[]>([]);
  /** Which exchange the answer surface shows — the newest unless the user re-opened an earlier one from the strip. */
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [thinkingText, setThinkingText] = useState<string | null>(null);
  /** Quick Peek state — a tapped card opens a compact detail view, not a new turn. */
  const [peek, setPeek] = useState<{ kind: string; id: string; data: AskPeek | null; loading: boolean } | null>(null);
  const [text, setText] = useState("");
  const [greetRun, setGreetRun] = useState(0);
  /** One conversation per opening of the overlay — follow-ups ("make it shorter") bind to it server-side. */
  const conversationId = useRef(`c-${Date.now().toString(36)}`);
  const rootRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const prevFocus = useRef<HTMLElement | null>(null);

  const reduced =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches &&
    !motionForced();

  const focusInput = useCallback(() => {
    setTimeout(() => inputRef.current?.focus(), 60);
  }, []);

  const openOverlay = useCallback(
    (prefill?: string) => {
      setOpen((wasOpen) => {
        if (!wasOpen) {
          prevFocus.current = document.activeElement as HTMLElement | null;
          closeSheet();
          setGreetRun((r) => r + 1);
          conversationId.current = `c-${Date.now().toString(36)}`;
        }
        return true;
      });
      if (prefill) setText(prefill);
      focusInput();
    },
    [focusInput],
  );

  const closeOverlay = useCallback(() => {
    setOpen(false);
    prevFocus.current?.focus();
    setTimeout(() => {
      setExchanges([]);
      setCurrentId(null);
      setThinkingText(null);
      setText("");
    }, 280);
  }, []);

  useEffect(() => {
    openFn = openOverlay;
    return () => {
      openFn = null;
    };
  }, [openOverlay]);

  // Capture phase so Esc, while open, doesn't also close panels underneath.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        e.stopPropagation();
        openOverlay();
        return;
      }
      if (!open) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        closeOverlay();
      } else if (e.key === "Tab") {
        const focusables = rootRef.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), textarea, [tabindex]:not([tabindex="-1"])',
        );
        if (!focusables || focusables.length === 0) return;
        const list = [...focusables];
        const first = list[0];
        const last = list[list.length - 1];
        if (!first || !last) return;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, openOverlay, closeOverlay]);

  // Auto-grow the borderless writing area with its content.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.max(44, el.scrollHeight)}px`;
  }, [text, open]);

  // Keep the writing position in view as the narrative grows.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [exchanges, thinkingText, open, peek]);

  const mentionMatch = MENTION_RE.exec(text);
  const mentionPeople = mentionMatch
    ? (people ?? []).filter((p) =>
        p.name.toLowerCase().startsWith((mentionMatch[1] ?? "").toLowerCase()),
      )
    : [];

  const insertMention = (p: Person) => {
    setText((t) => t.replace(MENTION_RE, `@${p.name.split(" ")[0]} `));
    inputRef.current?.focus();
  };

  const send = (given?: string) => {
    const t = (given ?? text).trim();
    if (!t || thinkingText) return;
    setText("");
    setPeek(null);
    setThinkingText(t);
    void data.ask(t, conversationId.current).then((ex) => {
      setTimeout(
        () => {
          setThinkingText(null);
          setExchanges((x) => [...x, ex]);
          setCurrentId(ex.exchangeId);
          focusInput();
        },
        reduced ? 0 : THINK_MS,
      );
    }).catch(() => {
      setThinkingText(null);
      // Last resort only (the server has its own graceful fallbacks): say so, keep the previous answer and context in place.
      const errId = `err-${Date.now()}`;
      setExchanges((x) => [...x, { exchangeId: errId, userText: t, at: new Date().toISOString(), response: { lead: tx.errorLead, prose: tx.errorProse, grounding: "unknown" } }]);
      setCurrentId(errId);
    });
  };

  /** History rail: show that turn again AND restore its context server-side (follow-ups bind to it). */
  const restoreTurn = (ex: AskExchange) => {
    setCurrentId(ex.exchangeId);
    void data.askRestore(conversationId.current, ex.exchangeId).catch(() => undefined);
    focusInput();
  };

  /** Object card tapped: Quick Peek (no new turn). */
  const peekObject = (kind: string, id: string, reveal = false) => {
    setPeek({ kind, id, data: reveal ? peek?.data ?? null : null, loading: true });
    void data.askPeek(conversationId.current, kind, id, reveal).then((p) => setPeek({ kind, id, data: p, loading: false })).catch(() => setPeek(null));
  };

  /** "Ask Xaviour about this": bounded quick context as a new turn; it becomes the active object. */
  const openObject = (kind: string, id: string) => {
    setPeek(null);
    if (thinkingText) return;
    setThinkingText(tx.opening);
    void data.askOpen(conversationId.current, kind, id).then((ex) => {
      setThinkingText(null);
      setExchanges((x) => [...x, ex]);
      setCurrentId(ex.exchangeId);
      focusInput();
    }).catch(() => setThinkingText(null));
  };

  /** A confirmable action was tapped: the server runs the allowlisted step and answers as a new turn. */
  const confirmAction = (exchangeId: string, key: string, label: string) => {
    if (thinkingText) return;
    setThinkingText(label);
    void data.askConfirm(conversationId.current, exchangeId, key).then((ex) => {
      setThinkingText(null);
      setExchanges((x) => [...x, ex]);
      setCurrentId(ex.exchangeId);
      focusInput();
    }).catch(() => setThinkingText(null));
  };

  const pending = (decisions ?? []).filter((d) => d.state !== "decided").length;
  const greeting =
    pending > 0
      ? {
          lead: tx.greetingPending(pending),
          accent: tx.greetingPendingAccent,
        }
      : { lead: tx.greetingFree, accent: tx.greetingFreeAccent };
  const engaged = exchanges.length > 0 || thinkingText !== null;
  const userLabel = user?.firstName ?? tx.you;
  const current = exchanges.find((ex) => ex.exchangeId === currentId) ?? exchanges[exchanges.length - 1];
  /** A resultCard still holding a confirmable action means Xaviour is asking — the orb forms a "?". */
  const awaiting = !!current?.response.resultCard?.actions.some((a) => a.confirmable);

  // The Orbit IS the state: this maps the overlay's machine onto Xaviour's one shared mood.
  useEffect(() => {
    if (!open) {
      orbit.set("idle");
      return;
    }
    if (thinkingText) {
      orbit.set("think"); // replaces every spinner on this surface
      return;
    }
    if (!current) {
      orbit.set("doubt"); // the opening greeting is itself a question
      return;
    }
    if (reduced) {
      orbit.set(awaiting ? "doubt" : "idle");
      return;
    }
    orbit.set("speak");
    const words = (current.response.lead ?? current.response.prose).trim().split(/\s+/).length;
    const settle = setTimeout(
      // Only settle if we are still the ones speaking — typing may have taken over.
      () => { if (orbit.mood === "speak") orbit.set(awaiting ? "doubt" : "idle"); },
      Math.min(words * REVEAL_STAGGER_MS, REVEAL_CAP_MS) + 900,
    );
    return () => clearTimeout(settle);
  }, [open, thinkingText, current, awaiting, reduced]);

  // Typing is listening — but never while a request is already in flight.
  useEffect(() => {
    if (!open || thinkingText || text.trim().length === 0) return;
    orbit.set("listen");
  }, [text, open, thinkingText]);

  const ready = text.trim().length > 0;

  return (
    <section
      ref={rootRef}
      aria-label={tx.ariaLabel}
      aria-hidden={!open}
      // Marks the app as "covered" so background shortcuts (e.g. the Today deck) stand down.
      data-overlay-open={open || undefined}
      className={`absolute inset-0 z-[100] flex flex-col overflow-hidden bg-[radial-gradient(70%_45%_at_15%_-5%,rgba(255,255,255,.9),transparent_55%),radial-gradient(60%_40%_at_90%_105%,rgba(91,124,255,.08),transparent_60%),linear-gradient(180deg,#F2F4FA,#F2F4FA)] transition-opacity duration-[360ms] ${
        open ? "opacity-100" : "pointer-events-none opacity-0"
      }`}
    >
      <header className="relative z-[2] flex flex-none items-center justify-between px-7 py-[22px]">
        <div className="flex items-center gap-[10px]">
          <span className="grid h-[34px] w-[34px] place-items-center rounded-[12px] bg-[linear-gradient(145deg,#111318,#343a47)] text-[15px] text-white">
            ✦
          </span>
          <strong className="text-[15px] font-[730] tracking-[-.02em]">Xaviour</strong>
        </div>
        <button
          type="button"
          onClick={closeOverlay}
          className="h-9 rounded-[12px] border border-line-2 bg-white/85 px-[15px] text-[13px] font-[600] text-ink-2 transition-colors duration-150 hover:bg-white"
        >
          {tx.close}
        </button>
      </header>

      <div
        ref={scrollRef}
        className="relative z-[2] flex min-h-0 flex-1 flex-col items-center overflow-y-auto scroll-smooth px-8 pb-6 pt-[1vh] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {/* Xaviour's presence, at the head of the reading column. Mounted only while open so the shared loop can stop. */}
        {open && <Orbit size={190} height={150} radiusScale={0.19} centerScale={0.62} particles={70} glyph className="flex-none" />}

        {/* The greeting collapses (never unmounts) once a turn exists, so its entrance never replays mid-conversation. */}
        <div
          className={`flex w-full flex-col items-center transition-all duration-[450ms] ease-spring ${
            engaged ? "h-0 overflow-hidden opacity-0" : ""
          }`}
        >
          <div className="mb-[14px] text-[11px] font-[700] uppercase tracking-[.22em] text-faint">
            {tx.eyebrow}
          </div>
          <h1 className="m-0 max-w-[20ch] text-center text-[clamp(34px,4.6vw,58px)] font-[760] leading-[1.06] tracking-[-.035em] text-ink [text-wrap:balance]">
            <EntranceScope mode={open && !reduced && !engaged ? "full" : "none"} runId={greetRun}>
              <HeroLine lead={greeting.lead} accent={greeting.accent} />
            </EntranceScope>
          </h1>
          <p className="m-0 mt-[18px] max-w-[62ch] text-center text-[16.5px] font-[500] leading-[1.6] text-muted [text-wrap:balance]">
            {tx.intro}
          </p>
        </div>

        {/* While the request is in flight the orb thinks; only the question stays on the page. */}
        {thinkingText && (
          <div className="max-w-[70ch] text-center text-[11px] font-[700] uppercase leading-[1.5] tracking-[.22em] text-faint">
            {userLabel} · {thinkingText}
          </div>
        )}

        {/* ONE answer at a time (the newest, or a re-opened one); earlier turns keep below in the rail. */}
        {current && !thinkingText && (
          <AnswerSurface key={current.exchangeId} exchange={current} userLabel={userLabel} reduced={reduced} onRefine={focusInput} onConfirm={confirmAction} onAsk={(t) => send(t)} onOpen={(k, id) => peekObject(k, id)} />
        )}
        {peek && <PeekPanel peek={peek.data} loading={peek.loading} onClose={() => setPeek(null)} onReveal={() => peekObject(peek.kind, peek.id, true)} onAsk={() => openObject(peek.kind, peek.id)} />}
        <HistoryStrip exchanges={exchanges.filter((ex) => ex.exchangeId !== currentId && !ex.userText.startsWith("("))} onPick={restoreTurn} />
      </div>

      {/* The composer: a writing line, not a chat bubble. Always at hand, with contextual suggestions. */}
      <div className="relative z-[3] mx-auto w-full max-w-[1180px] flex-none px-8 pb-[22px] pt-[14px]">
        <div className="mb-[14px] flex flex-wrap items-center gap-[9px]">
          {contextLabel(current, dt) && (
            <span className="inline-flex h-9 items-center gap-2 rounded-full bg-black/[.05] px-4 text-[12.5px] font-[650] text-ink-2"><span className="text-faint">{tx.context}</span>{contextLabel(current, dt)}</span>
          )}
          {suggestedPrompts(current, dt).map((p) => (
            <button key={p} type="button" onClick={() => send(p)} disabled={!!thinkingText} className="h-9 rounded-full border border-white/90 bg-white/90 px-4 text-[13px] font-[650] text-ink-2 shadow-[0_2px_10px_rgba(20,20,30,.06)] transition-all duration-[200ms] ease-spring enabled:hover:-translate-y-[2px] enabled:hover:bg-white enabled:hover:text-ink disabled:opacity-50">
              {p}
            </button>
          ))}
        </div>
        <div className="mb-[2px] text-[11px] font-[800] uppercase tracking-[.2em] text-faint">{userLabel}</div>
        <div className="flex items-end gap-[14px]">
          <div className="relative flex-1 border-b-[1.5px] border-[rgba(18,101,242,.45)] pb-[10px] pt-1">
            <textarea
              ref={inputRef}
              rows={1}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
              placeholder={tx.placeholder}
              className="block w-full resize-none overflow-hidden border-0 bg-transparent p-0 text-[27px] font-[500] leading-[1.3] tracking-[-.015em] text-ink caret-blue outline-none placeholder:text-faint"
            />
            {mentionPeople.length > 0 && (
              <div className="absolute bottom-[calc(100%+12px)] left-0 z-20 w-[310px] rounded-[18px] border border-line-2 bg-white/90 p-2 shadow-[0_18px_50px_rgba(38,46,58,.12)] backdrop-blur-[22px]">
                {mentionPeople.map((p) => {
                  const context = p.facts.find((f) => f.kind === "context")?.value ?? p.facts.find((f) => f.kind === "promise")?.value ?? p.role;
                  return (
                    <button key={p.personId} type="button" onClick={() => insertMention(p)} className="flex w-full items-center gap-[11px] rounded-[14px] border-0 bg-transparent p-[10px] text-left hover:bg-blue-soft">
                      <span className="grid h-9 w-9 place-items-center rounded-[13px] bg-paper-2 text-[13px] font-[800] text-ink-2">{p.initials}</span>
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-[730] text-ink">{p.name}</span>
                        <span className="mt-[2px] block truncate text-xs text-muted">{p.role} · {context}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <button
            type="button"
            aria-label={tx.send}
            disabled={!ready || !!thinkingText}
            onClick={() => send()}
            className={`grid h-[52px] w-[52px] flex-none place-items-center rounded-[16px] border-0 text-[19px] text-white transition-all duration-[220ms] ease-spring enabled:hover:-translate-y-px ${
              ready && !thinkingText ? "bg-blue shadow-[0_10px_24px_rgba(18,101,242,.35)]" : "bg-[#BCD0FB]"
            } disabled:cursor-default`}
          >
            ↑
          </button>
        </div>
        <div className="mt-[10px] flex flex-wrap justify-between gap-[14px] text-[12px] font-[500] text-faint">
          <span>{tx.hintKeys}</span>
          <span>{tx.hintSafety}</span>
        </div>
      </div>
    </section>
  );
}
