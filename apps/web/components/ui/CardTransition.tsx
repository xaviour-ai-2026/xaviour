"use client";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { motionForced } from "./SpaceEntrance";

const OUT_MS = 420;
const IN_MS = 520;
const IN_DELAY_MS = 80;

export type TransitionDirection = "forward" | "back";

/** True when the user prefers reduced motion (html.force-motion is a dev QA override). */
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    // Checked here too (not just on <html>) because child effects run before
    // AppShell's effect can stamp the force-motion class.
    const update = () => setReduced(mq.matches && !motionForced());
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return reduced;
}

type Snapshot = { key: string; node: ReactNode };

/**
 * Shared card-handoff motion (the app's one motion language) — a horizontal
 * page turn. `direction` is sampled when `transitionKey` changes:
 * "forward" (progress) — outgoing exits left, incoming enters from the right;
 * "back" (parked) — outgoing exits right, incoming returns from the left.
 * Out 420ms and in 520ms (delayed 80ms) overlap in the same grid cell — never
 * sequential, no empty frame. Container height eases with the same spring.
 * Transform + opacity only. Reduced motion: instant swap.
 */
export function CardTransition({
  transitionKey,
  direction = "forward",
  children,
}: {
  transitionKey: string;
  direction?: TransitionDirection;
  children: ReactNode;
}) {
  const reduced = usePrefersReducedMotion();
  const lastRef = useRef<Snapshot | null>(null);
  const [outgoing, setOutgoing] = useState<Snapshot | null>(null);
  const [activeDir, setActiveDir] = useState<TransitionDirection>("forward");
  const activeRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | undefined>(undefined);

  useLayoutEffect(() => {
    const prev = lastRef.current;
    if (prev && prev.key !== transitionKey && !reduced) {
      setOutgoing(prev);
      setActiveDir(direction);
      const t = setTimeout(() => setOutgoing(null), OUT_MS + 60);
      lastRef.current = { key: transitionKey, node: children };
      return () => clearTimeout(t);
    }
    lastRef.current = { key: transitionKey, node: children };
  }, [transitionKey, children, reduced, direction]);

  // Track the active card's natural height (also follows in-card expansion,
  // e.g. the alternatives grid) so the container can ease between sizes.
  useLayoutEffect(() => {
    const el = activeRef.current;
    if (!el) return;
    // Never pin a zero measurement (pre-layout ResizeObserver tick) — a
    // 0→N height transition would visibly spill children mid-flight.
    const measure = () => {
      const h = el.offsetHeight;
      if (h > 0) setHeight(h);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [transitionKey]);

  const suffix = activeDir === "forward" ? "fwd" : "back";

  return (
    // When reduced, no px height is set, so the height transition has nothing to animate.
    <div
      className="grid transition-[height] duration-[520ms] ease-spring"
      style={{ height: reduced ? undefined : height }}
    >
      {outgoing && (
        <div
          key={`out-${outgoing.key}`}
          aria-hidden
          className="pointer-events-none [grid-area:1/1]"
          style={{ animation: `card-out-${suffix} ${OUT_MS}ms var(--spring) forwards` }}
        >
          {outgoing.node}
        </div>
      )}
      <div
        key={transitionKey}
        ref={activeRef}
        className="self-start [grid-area:1/1]"
        style={
          reduced
            ? undefined
            : {
                animation: `card-in-${suffix} ${IN_MS}ms var(--spring) ${IN_DELAY_MS}ms both`,
              }
        }
      >
        {children}
      </div>
    </div>
  );
}
