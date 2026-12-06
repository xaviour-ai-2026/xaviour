"use client";

import { toggleCalendar } from "@/components/calendar/CalendarPanel";
import { useT } from "@/lib/i18n/client";
import { Orbit } from "@/lib/orbit/useOrbit";
import { AgentChip } from "./AgentChip";
import { SpaceNav } from "./SpaceNav";
import { TidyJobChip } from "./TidyJobChip";
import type { SpaceId } from "./spaces";

type Props = {
  active: SpaceId;
  onSelect: (id: SpaceId) => void;
};

export function Topbar({ active, onSelect }: Props) {
  const { t } = useT();
  return (
    <header className="relative z-40 grid h-[var(--chrome-topbar-h)] grid-cols-[1fr_auto_1fr] items-center border-b border-line bg-[rgba(250,250,247,.72)] pl-[27px] pr-6 backdrop-blur-[30px] backdrop-saturate-150 max-[960px]:grid-cols-[1fr_auto]">
      <div className="flex items-center gap-[11px]">
        {/* The mark IS Xaviour: the same living Orbit used in the dock and Ask, at the chrome mark size. */}
        <div className="grid h-[var(--chrome-mark)] w-[var(--chrome-mark)] place-items-center rounded-xl" aria-hidden="true">
          <Orbit size={36} radiusScale={0.3} particles={10} />
        </div>
        <div>
          <strong className="block text-[length:var(--chrome-brand-font)] font-[730] tracking-[-.025em]">
            Xaviour
          </strong>
          <span className="mt-px block text-[length:var(--chrome-brand-sub)] text-faint max-[960px]:hidden">
            {t.shell.brand.tagline}
          </span>
        </div>
      </div>

      <SpaceNav active={active} onSelect={onSelect} />

      {/* Compose lives in the Xaviour dock, not up here — the navigation stays
          about where you are, not what you can start. */}
      <div className="flex items-center gap-2 justify-self-end">
        <button
          type="button"
          aria-label={t.shell.calendar.open}
          onClick={toggleCalendar}
          className="grid h-[var(--chrome-chip-h)] w-[var(--chrome-chip-h)] place-items-center rounded-[13px] border border-line bg-white/62 shadow-[0_1px_2px_rgba(22,24,29,.025)] transition-all duration-[220ms] ease-spring hover:-translate-y-px hover:bg-white"
        >
          <svg
            viewBox="0 0 24 24"
            className="h-[var(--chrome-icon)] w-[var(--chrome-icon)] fill-none stroke-current stroke-[1.8]"
          >
            <rect x="3" y="5" width="18" height="16" rx="3" />
            <path d="M8 3v4M16 3v4M3 10h18" />
          </svg>
        </button>
        {/* Tidy V2: shows only while a background tidy/restore is running; tap returns to Tidy. */}
        <TidyJobChip onOpenTidy={() => onSelect("activity")} />
        <AgentChip active={active} />
      </div>
    </header>
  );
}
