"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n/client";
import { setPanelOpen } from "./panelState";

type SheetContent = {
  title: string;
  subtitle: string;
  node: ReactNode;
  onClose?: () => void;
};

/**
 * The right-hand detail sheet lives at the app-frame level (as in the locked
 * design) so it is never clipped by the sliding space track. Spaces open it
 * through this small bus; SheetHost renders it.
 */
let openFn: ((c: SheetContent) => void) | null = null;
let closeFn: (() => void) | null = null;

export function openSheet(content: SheetContent) {
  openFn?.(content);
}

export function closeSheet() {
  closeFn?.();
}

export function SheetHost() {
  const { t } = useT();
  const [content, setContent] = useState<SheetContent | null>(null);
  const [open, setOpen] = useState(false);
  const contentRef = useRef<SheetContent | null>(null);

  useEffect(() => {
    openFn = (c) => {
      contentRef.current = c;
      setContent(c); // stays mounted during the slide-out
      setOpen(true);
    };
    closeFn = () => {
      setOpen(false);
      contentRef.current?.onClose?.();
    };
    return () => {
      openFn = null;
      closeFn = null;
    };
  }, []);

  useEffect(() => {
    setPanelOpen("sheet", open);
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeSheet();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <>
      <div
        onClick={closeSheet}
        className={`absolute inset-x-0 bottom-0 top-[var(--chrome-topbar-h)] z-[45] bg-[rgba(28,31,37,.18)] backdrop-blur-[5px] transition-opacity duration-[280ms] ${
          open ? "opacity-100" : "pointer-events-none opacity-0"
        }`}
      />
      <aside
        role="dialog"
        aria-label={content?.title}
        aria-hidden={!open}
        className={`absolute bottom-[18px] right-[18px] top-[calc(var(--chrome-topbar-h)+18px)] z-[52] flex w-[min(480px,calc(100%-36px))] flex-col overflow-hidden rounded-[27px] border border-[rgba(14,16,20,.10)] bg-[rgba(250,251,248,.96)] shadow-float backdrop-blur-[34px] backdrop-saturate-[1.42] transition-transform duration-[420ms] ease-spring ${
          open ? "translate-x-0" : "translate-x-[calc(100%+50px)]"
        }`}
      >
        <header className="flex h-[70px] shrink-0 items-center justify-between border-b border-line px-5">
          <div>
            <strong className="block text-sm font-bold">{content?.title}</strong>
            <span className="mt-[3px] block text-[11px] text-muted">{content?.subtitle}</span>
          </div>
          <button
            type="button"
            aria-label={t.common.actions.close}
            onClick={closeSheet}
            className="grid h-8 w-8 place-items-center rounded-[10px] border border-line bg-white"
          >
            <svg viewBox="0 0 24 24" className="h-[14px] w-[14px] fill-none stroke-current stroke-2">
              <path d="m7 7 10 10M17 7 7 17" />
            </svg>
          </button>
        </header>
        <div className="overflow-auto p-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {content?.node}
        </div>
      </aside>
    </>
  );
}
