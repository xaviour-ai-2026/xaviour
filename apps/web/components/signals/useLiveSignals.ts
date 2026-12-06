"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { DataProvider } from "@/lib/data/provider";
import { useProviderQuery } from "@/lib/data/useData";
import { setPanelOpen } from "@/components/ui/panelState";
import { liveSet, railView, type LiveSignal } from "./liveModel";

/**
 * The Live Now hook: provider signals → liveModel (filter/urgency/order) →
 * selection state. Re-evaluates every 30s so expired codes vanish without a
 * resync. Presentation-free: the desktop rail (SignalsDock) and a later mobile
 * "Live N" chip/sheet call this and just draw.
 */
export function useLiveSignals() {
  const raw = useProviderQuery(useCallback((d: DataProvider) => d.getSignals(), []));
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);

  const live = useMemo(() => liveSet(raw ?? [], now), [raw, now]);
  // Re-evaluate exactly when the nearest item expires (the 30s tick alone could keep a dead code up to 30s).
  useEffect(() => {
    const next = Math.min(...live.map((l) => l.expiresAt ?? Infinity));
    if (!Number.isFinite(next) || next <= now) return;
    const t = setTimeout(() => setNow(Date.now()), Math.min(next - now + 50, 2_147_000_000));
    return () => clearTimeout(t);
  }, [live, now]);
  const [showAll, setShowAll] = useState(false);
  const { visible, overflow } = useMemo(() => railView(live, showAll), [live, showAll]);

  const [activeId, setActiveId] = useState<string | null>(null);
  const active: LiveSignal | null = live.find((l) => l.signal.signalId === activeId) ?? null;
  // Selection dies with the item (expired code, ended event, next sync).
  useEffect(() => { if (activeId && !active) setActiveId(null); }, [activeId, active]);
  useEffect(() => { setPanelOpen("signal-flyout", active !== null); return () => setPanelOpen("signal-flyout", false); }, [active]);

  const toggle = useCallback((id: string) => setActiveId((cur) => (cur === id ? null : id)), []);
  const close = useCallback(() => setActiveId(null), []);

  return { live, visible, overflow, showAll, setShowAll, count: live.length, active, activeId, toggle, close, now, loaded: raw !== undefined };
}
