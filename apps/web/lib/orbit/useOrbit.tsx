"use client";

/**
 * React binding for the Orbit engine.
 *
 * ONE shared mood: Xaviour is a single presence, so every mounted orb (dock,
 * Ask surface, compose header) reflects the same state. Components set the
 * mood through `orbit.*` — a module-level store rather than context, because
 * the setters are called from event handlers and async action code that has
 * no business being re-rendered.
 *
 * ONE animation loop: a single requestAnimationFrame drives every instance,
 * and it stops entirely when no orb is mounted (or the tab is hidden), so an
 * idle background tab costs nothing.
 */
import { useEffect, useRef } from "react";
import { makeOrb, type OrbitInstance, type OrbitMood, type OrbitOptions } from "./engine";

const mounted = new Set<OrbitInstance>();
let mood: OrbitMood = "idle";
let raf: number | null = null;

function tick() {
  for (const o of mounted) o.frame();
  raf = mounted.size > 0 ? requestAnimationFrame(tick) : null;
}

function start() {
  if (raf === null && mounted.size > 0 && typeof requestAnimationFrame === "function") {
    raf = requestAnimationFrame(tick);
  }
}

/** The product-wide Orbit control surface. Safe to call from anywhere, any time. */
export const orbit = {
  /** Current mood — Xaviour's state, shared by every orb on screen. */
  get mood(): OrbitMood {
    return mood;
  },
  set(next: OrbitMood) {
    mood = next;
    for (const o of mounted) o.setMood(next);
  },
  /** A per-word/per-beat kick during `speak`, or a confirmation thump. */
  hit(v = 1) {
    for (const o of mounted) o.hit(v);
  },
  /** Set a mood for a bounded moment, then fall back (usually to idle). */
  flash(next: OrbitMood, ms: number, then: OrbitMood = "idle") {
    orbit.set(next);
    setTimeout(() => {
      if (mood === next) orbit.set(then);
    }, ms);
  },
};

export interface OrbitProps extends OrbitOptions {
  /** CSS pixel size of the canvas. Height defaults to width (square). */
  size: number;
  height?: number;
  /** Orb radius as a fraction of the smaller canvas dimension. */
  radiusScale?: number;
  /** Vertical centre as a fraction of height — push down to leave "?" headroom. */
  centerScale?: number;
  className?: string;
}

/**
 * A mounted Orbit. Purely presentational: it joins the shared loop, adopts the
 * shared mood, and leaves cleanly. Canvas painting is client-only, and nothing
 * is drawn during SSR, so there is no hydration mismatch to worry about.
 */
export function Orbit({
  size,
  height,
  radiusScale,
  centerScale,
  particles,
  glyph,
  className,
}: OrbitProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const h = height ?? size;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let inst: OrbitInstance;
    try {
      inst = makeOrb(el, { particles, glyph });
    } catch {
      return; // no 2D context (very old browser / blocked canvas) — render nothing
    }
    inst.size(size, h, radiusScale, centerScale);
    inst.setMood(mood); // adopt Xaviour's CURRENT state, not a fresh idle
    mounted.add(inst);
    start();

    // A hidden tab gets no frames; resume in the state we left.
    const onVisible = () => {
      if (!document.hidden) start();
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      mounted.delete(inst);
      document.removeEventListener("visibilitychange", onVisible);
      if (mounted.size === 0 && raf !== null) {
        cancelAnimationFrame(raf);
        raf = null;
      }
    };
  }, [size, h, radiusScale, centerScale, particles, glyph]);

  return <canvas ref={ref} aria-hidden="true" className={className} style={{ width: size, height: h }} />;
}
