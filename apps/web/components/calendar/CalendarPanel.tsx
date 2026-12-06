"use client";

import { useCallback, useEffect, useState } from "react";
import { setPanelOpen } from "@/components/ui/panelState";
import { toast } from "@/components/ui/Toast";
import type { DataProvider } from "@/lib/data/provider";
import { useProviderQuery } from "@/lib/data/useData";
import { useT } from "@/lib/i18n/client";

/** Module bus so the topbar calendar button can toggle the panel. */
let toggleFn: (() => void) | null = null;
export function toggleCalendar() {
  toggleFn?.();
}

const DOT: Record<string, string> = {
  protected: "bg-green",
  meeting: "bg-blue",
  review: "bg-amber",
  empty: "bg-[#d3d5d3]",
};

/**
 * Right-edge narrative calendar (.calendar-edge / .calendar-drawer in the
 * lock). Read-only story of the day from the provider. True viewport edge;
 * geometry from --chrome-* tokens; Esc closes; reduced-motion = instant.
 */
export function CalendarPanel() {
  const { t } = useT();
  const c = t.shell.calendar;
  const day = useProviderQuery(useCallback((d: DataProvider) => d.getCalendarDay(), []));
  const [open, setOpen] = useState(false);

  useEffect(() => {
    toggleFn = () => setOpen((v) => !v);
    return () => {
      toggleFn = null;
    };
  }, []);

  useEffect(() => {
    setPanelOpen("calendar", open);
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!day) return null;

  return (
    <>
      <div
        onClick={() => setOpen(false)}
        className={`absolute inset-x-0 bottom-0 top-[var(--chrome-topbar-h)] z-[47] bg-[rgba(221,225,222,.16)] backdrop-blur-[1px] transition-opacity duration-300 ${
          open ? "opacity-100" : "pointer-events-none opacity-0"
        }`}
      />
      <button
        type="button"
        aria-label={open ? c.close : c.open}
        onClick={() => setOpen((v) => !v)}
        className="absolute top-1/2 z-[52] h-[var(--chrome-edge-tab-h)] w-[var(--chrome-edge-tab-w)] -translate-y-1/2 rounded-l-[18px] border border-r-0 border-line-2 bg-white/82 shadow-[-8px_12px_32px_rgba(24,28,34,.10)] backdrop-blur-[24px] transition-all duration-[420ms] ease-spring max-[760px]:hidden"
        style={{ right: open ? "calc(var(--chrome-drawer-w) - 1px)" : "-1px" }}
      >
        <span className="mx-auto block h-[46px] w-[5px] rounded-[5px] bg-[#9fbdf9]" />
      </button>

      <aside
        aria-label={c.panelAria}
        aria-hidden={!open}
        className={`absolute bottom-0 right-0 top-[var(--chrome-topbar-h)] z-[51] w-[var(--chrome-drawer-w)] overflow-hidden rounded-l-[30px] border-l border-line-2 bg-[rgba(252,253,251,.97)] shadow-[-35px_0_90px_rgba(24,28,34,.16)] backdrop-blur-[40px] backdrop-saturate-[1.35] transition-transform duration-[440ms] ease-spring max-[760px]:w-full max-[760px]:rounded-none ${
          open ? "translate-x-0" : "translate-x-[102%]"
        }`}
      >
        <div className="h-full overflow-auto p-[35px_38px_40px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <header className="flex justify-between gap-5">
            <div>
              <span className="text-[9.5px] font-[730] uppercase tracking-[.11em] text-faint">
                {day.dayLabel}
              </span>
              <h2 className="mb-0 mt-[10px] text-[31px] leading-[1.04] tracking-[-.047em]">
                {day.headline}
              </h2>
            </div>
            <button
              type="button"
              aria-label={c.closeCalendar}
              onClick={() => setOpen(false)}
              className="grid h-10 w-10 shrink-0 place-items-center rounded-[14px] border-0 bg-[rgba(14,16,20,.045)] text-muted"
            >
              <svg viewBox="0 0 24 24" className="h-[18px] w-[18px] fill-none stroke-current stroke-2">
                <path d="m7 7 10 10M17 7 7 17" />
              </svg>
            </button>
          </header>

          <p className="mb-[29px] mt-[17px] text-sm leading-[1.65] text-muted">{day.summary}</p>

          <div className="relative before:absolute before:bottom-[18px] before:left-[7px] before:top-[10px] before:w-[2px] before:bg-[#e4e6e4]">
            {day.items.map((item) => (
              <article key={item.itemId} className="relative pb-[27px] pl-9">
                <i
                  className={`absolute left-0 top-[5px] box-content h-4 w-4 rounded-full border-4 border-white shadow-[0_0_0_1px_var(--line-2)] ${DOT[item.kind]}`}
                />
                <span className="text-xs font-[700] tracking-[.025em] text-faint">{item.timeLabel}</span>
                <h3 className="mb-1 mt-1 text-[16.5px] tracking-[-.025em]">{item.title}</h3>
                <p className="m-0 text-[13.5px] leading-[1.55] text-muted">{item.narrative}</p>
              </article>
            ))}
          </div>

          <footer className="mt-1 border-t border-line pt-[21px] text-[12.5px] leading-[1.55] text-muted">
            <b className="font-[650] text-ink-2">{c.why}</b> {day.whyNote}{" "}
            <button
              type="button"
              onClick={() => toast(c.gridToast)}
              className="border-0 bg-transparent p-0 font-[650] text-blue"
            >
              {c.gridLink}
            </button>
          </footer>
        </div>
      </aside>
    </>
  );
}
