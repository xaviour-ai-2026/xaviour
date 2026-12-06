"use client";

import { useCallback, useEffect, useState } from "react";
import { AskOverlay } from "@/components/ask/AskOverlay";
import { CalendarPanel } from "@/components/calendar/CalendarPanel";
import { ComposeHost } from "@/components/compose/ComposeHost";
import { SignalsDock } from "@/components/signals/SignalsDock";
import { PeopleSpace } from "@/components/spaces/people/PeopleSpace";
import { TidySpace } from "@/components/spaces/tidy/TidySpace";
import { ReviewSpace } from "@/components/spaces/review/ReviewSpace";
import { TodaySpace } from "@/components/spaces/today/TodaySpace";
import { WaitingSpace } from "@/components/spaces/waiting/WaitingSpace";
import { SheetHost } from "@/components/ui/Sheet";
import { SpaceEntrance } from "@/components/ui/SpaceEntrance";
import { Toaster } from "@/components/ui/Toast";
import { useT } from "@/lib/i18n/client";
import { Topbar } from "./Topbar";
import { XaviourDock } from "./XaviourDock";
import { SPACES, spaceLabel, type SpaceId } from "./spaces";

export function AppShell() {
  const { t } = useT();
  const [active, setActive] = useState<SpaceId>("today");
  const activeIndex = SPACES.findIndex((s) => s.id === active);

  const selectSpace = useCallback((id: SpaceId) => setActive(id), []);

  // Dev-only QA hatch: ?motion=force re-enables animation on OS reduced-motion machines.
  useEffect(() => {
    if (process.env.NODE_ENV === "production") return;
    if (["force", "slow"].includes(new URLSearchParams(window.location.search).get("motion") ?? "")) {
      document.documentElement.classList.add("force-motion");
    }
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const n = Number(e.key);
      if (n >= 1 && n <= SPACES.length) {
        e.preventDefault();
        const space = SPACES[n - 1];
        if (space) setActive(space.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    // Full-bleed: the app fills the viewport; the porcelain wash is its own background.
    <div className="relative isolate h-dvh w-full overflow-hidden bg-[radial-gradient(circle_at_52%_-18%,rgba(255,255,255,.98),transparent_46%),var(--app)]">
      <div className="grain" />
      <Topbar active={active} onSelect={selectSpace} />

      <main className="relative h-[calc(100%-var(--chrome-topbar-h))] overflow-hidden">
        <div className="pointer-events-none absolute left-1/2 top-[47%] h-[920px] w-[920px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[radial-gradient(circle,rgba(107,145,204,.15),rgba(255,255,255,0)_66%)] blur-[3px]" />
        <div
          className="flex h-full transition-transform duration-[420ms] ease-spring motion-reduce:transition-none"
          style={{ transform: `translateX(-${activeIndex * 100}%)` }}
        >
          {SPACES.map((space) => (
            <section
              key={space.id}
              aria-label={spaceLabel(t, space.id)}
              aria-hidden={space.id !== active}
              className="relative z-[2] h-full w-full shrink-0 overflow-auto px-[46px] pb-[var(--rhythm-stage-pb)] pt-[var(--rhythm-stage-pt)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden max-[960px]:px-[18px]"
            >
              <SpaceEntrance spaceId={space.id} active={active === space.id}>
                {space.id === "today" ? (
                  <TodaySpace isActive={active === "today"} />
                ) : space.id === "waiting" ? (
                  <WaitingSpace />
                ) : space.id === "review" ? (
                  <ReviewSpace />
                ) : space.id === "people" ? (
                  <PeopleSpace />
                ) : (
                  <TidySpace />
                )}
              </SpaceEntrance>
            </section>
          ))}
        </div>
        <SheetHost />
      </main>
      {/* Root-level, never inside <main>: that box is overflow-hidden and the
          space track is transformed, either of which would clip a floating
          dock or trap a full-screen dialog inside a panel. */}
      <XaviourDock />
      <ComposeHost />
      <SignalsDock />
      <CalendarPanel />
      <AskOverlay />
      <Toaster />
    </div>
  );
}
