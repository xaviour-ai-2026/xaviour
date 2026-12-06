/**
 * Deterministic scene clock for film capture: each scene declares beats as
 * [ms-from-mount, phase-name]; the hook fires them once, in order, from a
 * clean initial state. Re-mount (fresh page load) restarts identically.
 */
"use client";

import { useEffect, useState } from "react";

export function useTimeline<P extends string>(beats: ReadonlyArray<readonly [number, P]>, initial: P): P {
  const [phase, setPhase] = useState<P>(initial);
  useEffect(() => {
    const timers = beats.map(([at, p]) => setTimeout(() => setPhase(p), at));
    return () => timers.forEach(clearTimeout);
    // Beat tables are module constants — never re-schedule mid-scene.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return phase;
}

/** Ranks phases so scenes can ask "has beat X happened yet". */
export function atLeast<P extends string>(order: readonly P[], current: P, target: P): boolean {
  return order.indexOf(current) >= order.indexOf(target);
}
