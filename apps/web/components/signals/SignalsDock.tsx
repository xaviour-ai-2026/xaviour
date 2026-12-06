"use client";

import { useEffect, useState } from "react";
import type { Dict } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import { SignalFlyout } from "./SignalFlyout";
import { useLiveSignals } from "./useLiveSignals";
import { RAIL_MAX, type Urgency } from "./liveModel";

/**
 * Live Now — the compact LEFT-EDGE rail (.signal-handle / .live-rail / .live-pop
 * in the lock). Three-stage disclosure: handle → icon rail → flyout (the Quick
 * Glance surface). Nothing renders when nothing is live — no left-edge UI at
 * all. Geometry from --chrome-* tokens; anchored to the true viewport edge.
 * The rail only DRAWS: what is live, how urgent, in which order and how many
 * fit come from useLiveSignals/liveModel (shared with the future mobile chip).
 */
export function SignalsDock() {
  const { t } = useT();
  const r = t.signals.rail;
  const { visible, overflow, showAll, setShowAll, active, activeId, toggle, close, live } = useLiveSignals();
  const [expanded, setExpanded] = useState(true);

  useEffect(() => {
    if (!activeId) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeId, close]);

  if (live.length === 0) return null; // quiet when empty — no handle, no rail

  const collapse = () => { setExpanded((v) => !v); close(); };

  return (
    <>
      <button
        type="button"
        aria-label={expanded ? r.hide : r.show}
        onClick={collapse}
        className="absolute top-1/2 z-[27] h-[var(--chrome-edge-tab-h)] w-[var(--chrome-edge-tab-w)] -translate-y-1/2 rounded-r-[18px] border border-l-0 border-line-2 bg-white/82 shadow-[8px_12px_32px_rgba(24,28,34,.10)] backdrop-blur-[24px] transition-all duration-[350ms] ease-spring"
        style={{ left: expanded ? "calc(20px + var(--chrome-live-btn) + 4px)" : "-1px" }}
      >
        <span className={`mx-auto block h-[46px] w-[5px] rounded-[5px] transition-colors duration-300 ${expanded ? "bg-[#9fbdf9]" : "bg-[#c7cbd0]"}`} />
      </button>

      <aside
        aria-label={r.aria}
        className={`absolute left-5 top-1/2 z-[25] flex -translate-y-1/2 flex-col items-center gap-[10px] transition-all duration-[380ms] ease-spring ${
          expanded ? "" : "pointer-events-none -translate-x-[90px] opacity-0"
        }`}
      >
        <span className="mb-[2px] rotate-180 text-[8.5px] font-[740] uppercase tracking-[.13em] text-faint [writing-mode:vertical-rl]">
          {r.liveNow}
        </span>
        {visible.map(({ signal: s, urgency }) => (
          <button
            key={s.signalId}
            type="button"
            aria-label={`${s.title} — ${urgencyWord(urgency, t)}`}
            onClick={() => toggle(s.signalId)}
            className={`relative grid h-[var(--chrome-live-btn)] w-[var(--chrome-live-btn)] place-items-center rounded-[18px] border text-[22px] shadow-[0_13px_34px_rgba(24,28,34,.12)] backdrop-blur-[20px] transition-all duration-[220ms] ease-spring ${
              activeId === s.signalId
                ? "translate-x-[3px] border-[rgba(18,101,242,.28)] bg-white"
                : "border-line bg-white/78 hover:translate-x-[3px] hover:border-[rgba(18,101,242,.28)] hover:bg-white"
            }`}
          >
            {s.icon}
            <UrgencyDot urgency={urgency} security={s.kind === "otp"} />
          </button>
        ))}
        {overflow > 0 && (
          <button type="button" onClick={() => setShowAll(true)} aria-label={r.showMore(overflow)} className="rounded-full border border-line bg-white/78 px-2 text-[10.5px] font-[700] text-muted backdrop-blur-[20px]">+{overflow}</button>
        )}
        {showAll && live.length > RAIL_MAX && (
          <button type="button" onClick={() => setShowAll(false)} aria-label={r.showFewer} className="rounded-full border border-line bg-white/78 px-2 text-[10.5px] font-[700] text-muted backdrop-blur-[20px]">–</button>
        )}
      </aside>

      <aside
        aria-hidden={!active}
        className={`absolute top-1/2 z-[28] w-[var(--chrome-flyout-w)] overflow-hidden rounded-[27px] border border-line-2 bg-[rgba(252,253,251,.96)] shadow-float backdrop-blur-[34px] backdrop-saturate-[1.4] transition-all duration-300 ease-spring ${
          active ? "-translate-y-1/2 opacity-100" : "pointer-events-none -translate-x-[18px] -translate-y-1/2 scale-[.97] opacity-0"
        }`}
        style={{ left: "calc(20px + var(--chrome-live-btn) + 15px)" }}
      >
        {active && (
          <SignalFlyout
            key={active.signal.signalId}
            live={active}
            tripSibling={live.map((l) => l.signal).find(
              (s) => s.signalId !== active.signal.signalId && "tripGroup" in s && "tripGroup" in active.signal && s.tripGroup !== undefined && s.tripGroup === active.signal.tripGroup,
            )}
            onClose={close}
          />
        )}
      </aside>
    </>
  );
}

function urgencyWord(u: Urgency, t: Dict): string {
  return t.signals.rail.urgency[u];
}

/** Urgency indicator (the lock's .ping): now = pulsing (green for codes, amber otherwise); soon = quiet blue dot; calm = none. */
function UrgencyDot({ urgency, security }: { urgency: Urgency; security: boolean }) {
  if (urgency === "calm") return null;
  if (urgency === "soon") return <i className="absolute -right-[2px] -top-[2px] box-content h-[9px] w-[9px] rounded-full border-2 border-app bg-blue" />;
  return (
    <i className={`absolute -right-[2px] -top-[2px] box-content h-[11px] w-[11px] rounded-full border-2 border-app [animation:ping-pulse_1.6s_ease-in-out_infinite] motion-reduce:animate-none ${security ? "bg-green" : "bg-amber"}`} />
  );
}
