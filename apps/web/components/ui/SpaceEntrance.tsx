"use client";

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

export type EntranceMode = "full" | "quick" | "none";

type EntranceState = { mode: EntranceMode; runId: number };

const EntranceContext = createContext<EntranceState>({ mode: "none", runId: 0 });
export const useEntrance = () => useContext(EntranceContext);

/** Lets non-space surfaces (e.g. the Ask overlay) drive HeroLine typing. */
export function EntranceScope({
  mode,
  runId,
  children,
}: EntranceState & { children: ReactNode }) {
  return <EntranceContext.Provider value={{ mode, runId }}>{children}</EntranceContext.Provider>;
}

/**
 * ?motion=force re-enables motion on reduced-OS machines; ?motion=slow also
 * slows typing for QA capture. Dev-only: inert in production builds.
 */
export function motionParam(): string | null {
  if (typeof window === "undefined" || process.env.NODE_ENV === "production") return null;
  return new URLSearchParams(window.location.search).get("motion");
}

export function motionForced(): boolean {
  const p = motionParam();
  return p === "force" || p === "slow";
}

/** Session memory: which spaces were visited and when they were last left. */
const visits = new Map<string, { visited: boolean; leftAt: number }>();
const REVISIT_FULL_AFTER_MS = 30_000;

/**
 * Space-entrance choreography (Loop 6.2).
 * Full entrance (first visit per session, or returning after >=30s away):
 * eyebrow beat, hero TYPES itself (HeroLine), copy/cards arrive as typing
 * ends — ~1.2s total. Quick entrance (fast re-visits): the 540ms 6.1
 * timeline, no typing. Switching away mid-entrance snaps to final instantly;
 * input is never blocked. Reduced motion: everything instant.
 */
export function SpaceEntrance({
  spaceId,
  active,
  children,
}: {
  spaceId: string;
  active: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<EntranceState>({ mode: "none", runId: 0 });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rec = visits.get(spaceId) ?? { visited: false, leftAt: 0 };

    if (!active) {
      // Leaving: snap everything to final so a quick return finds it settled.
      if (rec.visited) visits.set(spaceId, { visited: true, leftAt: Date.now() });
      el.classList.remove("space-enter", "space-enter-full");
      setState((s) => ({ mode: "none", runId: s.runId }));
      return;
    }

    const reduced =
      window.matchMedia("(prefers-reduced-motion: reduce)").matches && !motionForced();
    const mode: EntranceMode = reduced
      ? "none"
      : !rec.visited || Date.now() - rec.leftAt >= REVISIT_FULL_AFTER_MS
        ? "full"
        : "quick";
    visits.set(spaceId, { visited: true, leftAt: rec.leftAt });

    el.classList.remove("space-enter", "space-enter-full");
    if (mode !== "none") {
      void el.offsetWidth; // reflow so the timeline restarts on every activation
      el.classList.add(mode === "full" ? "space-enter-full" : "space-enter");
    }
    setState((s) => ({ mode, runId: s.runId + 1 }));
  }, [active, spaceId]);

  return (
    <EntranceContext.Provider value={state}>
      <div ref={ref}>{children}</div>
    </EntranceContext.Provider>
  );
}
