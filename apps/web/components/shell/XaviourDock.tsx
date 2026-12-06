"use client";

/**
 * The Xaviour dock — the product's one persistent point of contact.
 *
 * The Orbit IS Xaviour, not a compose button: tapping it opens Ask (the
 * existing narrative surface, unchanged), and the pencil beside it writes.
 * Hovering reveals the rest of what Xaviour can start right now. Everything
 * here is an ENTRY POINT to something that already exists — the dock owns no
 * behaviour of its own beyond routing.
 *
 * Mounted as a direct child of the app root (never inside <main>, which is
 * overflow-hidden and would clip the hover fan) and it yields to any open
 * panel through the shared panelState bus, exactly as the old Ask dock did.
 *
 * Keys: C opens compose; Cmd/Ctrl+K belongs to Ask and is handled there.
 */
import { useEffect, useRef, useState } from "react";
import { toggleAsk } from "@/components/ask/AskOverlay";
import { openCompose } from "@/components/compose/ComposeHost";
import { subscribePanels } from "@/components/ui/panelState";
import type { Dict } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import { Orbit } from "@/lib/orbit/useOrbit";

type FanAction = { icon: keyof typeof ICONS; label: string; kbd?: string; primary?: boolean; run: () => void };

const ICONS = {
  ask: <path d="M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3Z" />,
  mail: <path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1Z" />,
  follow: <><path d="M9 14l-4-4 4-4" /><path d="M5 10h9a5 5 0 0 1 5 5v3" /></>,
  nudge: <><circle cx="12" cy="12" r="8" /><path d="M12 8v4l2.5 2.5" /></>,
} as const;

/**
 * What the dock offers. Data-driven on purpose: a person, a message or a
 * dropped file can later supply its own set (Reply / Follow up / Send file)
 * without the dock learning anything about those surfaces.
 */
function fanFor(context: "default", t: Dict): FanAction[] {
  void context;
  const d = t.shell.dock;
  return [
    { icon: "ask", label: d.askXaviour, kbd: "⌘K", primary: true, run: () => toggleAsk() },
    { icon: "mail", label: d.newEmail, kbd: "C", run: () => openCompose() },
    { icon: "follow", label: d.followUp, run: () => openCompose({ seed: d.followUpSeed }) },
    { icon: "nudge", label: d.nudge, run: () => openCompose({ seed: d.nudgeSeed }) },
    // No "Send a file" yet: COMPOSE_DRAFT builds a text/plain message and the
    // Gmail adapter has no multipart path, so an attach control would be a
    // promise the backend cannot keep.
  ];
}

export function XaviourDock() {
  const { t } = useT();
  const [panelOpen, setPanelOpen] = useState(false);
  const [fanned, setFanned] = useState(false);
  const [hinted, setHinted] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const fanTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => subscribePanels(setPanelOpen), []);

  // The first-run nudge: one quiet bubble, gone the moment the user does anything.
  useEffect(() => {
    const show = setTimeout(() => setHinted(true), 2200);
    const hide = setTimeout(() => setHinted(false), 9000);
    const dismiss = () => setHinted(false);
    window.addEventListener("pointerdown", dismiss);
    window.addEventListener("keydown", dismiss);
    return () => {
      clearTimeout(show);
      clearTimeout(hide);
      window.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("keydown", dismiss);
    };
  }, []);

  /**
   * `C` opens compose. Guarded the way TodayDeck guards its own keys: never
   * while typing, never with a modifier (⌘K is Ask's), and never while an
   * overlay owns the screen — otherwise the letter "c" would open a composer
   * mid-sentence.
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "c" && e.key !== "C") return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t?.matches?.("input, textarea, [contenteditable=true], select")) return;
      if (document.querySelector("[data-focus-open], [data-overlay-open], [data-compose-open]")) return;
      e.preventDefault();
      openCompose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const openFan = () => {
    if (fanTimer.current) clearTimeout(fanTimer.current);
    fanTimer.current = setTimeout(() => setFanned(true), 230);
  };
  const closeFan = () => {
    if (fanTimer.current) clearTimeout(fanTimer.current);
    fanTimer.current = setTimeout(() => setFanned(false), 260);
  };

  const actions = fanFor("default", t);

  return (
    <div
      ref={wrapRef}
      onMouseEnter={openFan}
      onMouseLeave={closeFan}
      onFocus={() => setFanned(true)}
      onBlur={(e) => {
        if (!wrapRef.current?.contains(e.relatedTarget as Node)) setFanned(false);
      }}
      className={`absolute bottom-5 right-5 z-[46] flex flex-col items-end justify-end transition-all duration-[320ms] ease-spring ${
        panelOpen ? "pointer-events-none translate-y-3 opacity-0" : ""
      }`}
    >
      {hinted && !fanned && (
        <div className="mb-2.5 max-w-[230px] animate-[fadeUp_.45s_var(--spring)] rounded-[14px_14px_4px_14px] bg-ink px-3.5 py-2.5 text-[12.5px] font-[550] leading-[1.45] text-white shadow-[0_12px_30px_rgba(20,22,42,.3)]">
          {t.shell.dock.hint}
        </div>
      )}

      {/* Absolute so the collapsed fan takes no layout space — otherwise the
          dock and the hint would sit a fan's height off the corner. */}
      <div
        role="menu"
        aria-label={t.shell.dock.menuAria}
        aria-hidden={!fanned}
        className={`absolute bottom-[76px] right-0 flex flex-col items-end gap-[7px] transition-all duration-300 ease-spring ${
          fanned ? "translate-y-0 opacity-100" : "pointer-events-none translate-y-2 opacity-0"
        }`}
      >
        {actions.map((a) => (
          <button
            key={a.label}
            type="button"
            role="menuitem"
            tabIndex={fanned ? 0 : -1}
            onClick={() => {
              setFanned(false);
              setHinted(false);
              a.run();
            }}
            className={`inline-flex h-9 items-center gap-[9px] rounded-[13px] border px-[15px] pl-[11px] text-[12.5px] font-[600] shadow-[0_2px_8px_rgba(20,20,30,.07)] backdrop-blur-[20px] backdrop-saturate-[1.3] transition-all duration-[220ms] ease-spring hover:-translate-x-0.5 ${
              a.primary
                ? "border-ink bg-ink text-white hover:bg-[#1d2129]"
                : "border-line-2 bg-white/92 text-ink-2 hover:bg-white hover:text-ink"
            }`}
          >
            <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-none stroke-current stroke-[1.7]">
              {ICONS[a.icon]}
            </svg>
            {a.label}
            {a.kbd && (
              <kbd
                className={`rounded-[5px] px-[5px] py-[2px] font-mono text-[10px] opacity-70 ${
                  a.primary ? "bg-white/[.16]" : "bg-black/[.06]"
                }`}
              >
                {a.kbd}
              </kbd>
            )}
          </button>
        ))}
      </div>

      {/* The dock itself: one porcelain pill holding Xaviour and the pen. */}
      <div className="group flex items-center gap-1 rounded-full border border-white/90 bg-white/72 p-[6px_7px] shadow-[0_6px_18px_rgba(20,20,30,.10),0_24px_60px_rgba(20,20,30,.14)] backdrop-blur-[22px] backdrop-saturate-150 transition-all duration-[250ms] ease-spring hover:shadow-[0_8px_22px_rgba(20,20,30,.13),0_30px_70px_rgba(20,20,30,.18)]">
        <button
          type="button"
          aria-label={t.shell.dock.askAria}
          onClick={() => {
            setFanned(false);
            setHinted(false);
            toggleAsk();
          }}
          className="grid h-[58px] w-[58px] place-items-center rounded-full transition-transform duration-[250ms] ease-spring hover:scale-[1.06]"
        >
          <Orbit size={58} radiusScale={0.24} particles={12} />
        </button>

        <span className="max-w-0 overflow-hidden whitespace-nowrap text-[12.5px] font-[650] text-ink-2 transition-all duration-300 ease-spring group-hover:max-w-[70px] group-hover:pl-2 group-hover:pr-1">
          {t.shell.dock.write}
        </span>

        <button
          type="button"
          aria-label={t.shell.dock.newEmailAria}
          title={t.shell.dock.newEmailTitle}
          onClick={() => {
            setFanned(false);
            setHinted(false);
            openCompose();
          }}
          className="relative grid h-[46px] w-[46px] place-items-center rounded-full bg-[linear-gradient(150deg,#2A2E44,#14162A)] text-white shadow-[inset_0_1px_1px_rgba(255,255,255,.22),0_6px_16px_rgba(20,22,42,.3)] transition-all duration-[220ms] ease-spring hover:-translate-y-0.5 hover:shadow-[inset_0_1px_1px_rgba(255,255,255,.22),0_10px_22px_rgba(20,22,42,.38)]"
        >
          <svg viewBox="0 0 24 24" className="h-[19px] w-[19px] fill-none stroke-current stroke-[1.8] [stroke-linecap:round] [stroke-linejoin:round]">
            <path d="M4 20l1.2-4.2L16.8 4.2a2.05 2.05 0 0 1 2.9 2.9L8.2 18.8 4 20Z" />
            <path d="M14.5 6.5l3 3" />
          </svg>
        </button>
      </div>
    </div>
  );
}
