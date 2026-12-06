"use client";

/**
 * Tiny pub/sub for "is any panel/flyout/sheet open" — the Ask dock collapses
 * while one is. Panels call setPanelOpen(key, open); subscribers get the
 * aggregate.
 */
const openPanels = new Set<string>();
const listeners = new Set<(anyOpen: boolean) => void>();

export function setPanelOpen(key: string, open: boolean) {
  const before = openPanels.size > 0;
  if (open) openPanels.add(key);
  else openPanels.delete(key);
  const after = openPanels.size > 0;
  if (before !== after) listeners.forEach((l) => l(after));
}

export function subscribePanels(listener: (anyOpen: boolean) => void): () => void {
  listeners.add(listener);
  listener(openPanels.size > 0);
  return () => {
    listeners.delete(listener);
  };
}
