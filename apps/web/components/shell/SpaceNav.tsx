"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { DataProvider } from "@/lib/data/provider";
import { useProviderQuery } from "@/lib/data/useData";
import { useT } from "@/lib/i18n/client";
import { SPACES, spaceLabel, type SpaceId } from "./spaces";

/** Live badge counts, read through the DataProvider. Hidden at zero (as in the lock). */
function useBadges(): Partial<Record<SpaceId, { count: number; tone: "red" | "amber" }>> {
  const counts = useProviderQuery(
    useCallback(async (data: DataProvider) => {
      const [decisions, reviews] = await Promise.all([data.getDecisions(), data.getReviewItems()]);
      return {
        today: decisions.filter((d) => d.state !== "decided").length,
        review: reviews.filter((r) => r.state === "open").length,
      };
    }, []),
  );
  return {
    ...(counts && counts.today > 0 ? { today: { count: counts.today, tone: "red" as const } } : {}),
    ...(counts && counts.review > 0 ? { review: { count: counts.review, tone: "amber" as const } } : {}),
  };
}

type Props = {
  active: SpaceId;
  onSelect: (id: SpaceId) => void;
};

/** Five-space segmented control with a white pill that springs between segments. */
export function SpaceNav({ active, onSelect }: Props) {
  const { t } = useT();
  const badges = useBadges();
  const listRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<Map<SpaceId, HTMLButtonElement>>(new Map());
  const [pill, setPill] = useState<{ left: number; width: number } | null>(null);

  useEffect(() => {
    const measure = () => {
      const btn = buttonRefs.current.get(active);
      const list = listRef.current;
      if (!btn || !list) return;
      setPill({ left: btn.offsetLeft, width: btn.offsetWidth });
    };
    measure();
    const observer = new ResizeObserver(measure);
    if (listRef.current) observer.observe(listRef.current);
    return () => observer.disconnect();
  }, [active]);

  return (
    <nav
      ref={listRef}
      aria-label={t.shell.nav.primary}
      className="relative flex items-center gap-[3px] justify-self-center rounded-[15px] border border-line bg-white/56 p-1 shadow-[0_1px_2px_rgba(20,22,26,.03)] max-[960px]:hidden"
    >
      {pill && (
        <span
          aria-hidden
          className="absolute rounded-[11px] bg-white shadow-[0_3px_10px_rgba(22,24,29,.09)] transition-all duration-[280ms] ease-spring"
          style={{ left: pill.left, width: pill.width, top: 4, bottom: 4 }}
        />
      )}
      {SPACES.map((space) => {
        const badge = badges[space.id];
        const on = active === space.id;
        return (
          <button
            key={space.id}
            type="button"
            ref={(el) => {
              if (el) buttonRefs.current.set(space.id, el);
              else buttonRefs.current.delete(space.id);
            }}
            aria-current={on ? "page" : undefined}
            onClick={() => onSelect(space.id)}
            className={`relative z-[1] flex h-[var(--chrome-nav-btn-h)] items-center gap-[7px] rounded-[11px] border-0 bg-transparent px-[var(--chrome-nav-pad-x)] text-[length:var(--chrome-nav-font)] font-[650] transition-colors duration-[220ms] ease-spring ${
              on ? "text-ink" : "text-muted hover:text-ink"
            }`}
          >
            {spaceLabel(t, space.id)}
            {badge && (
              <span
                className={`grid h-[var(--chrome-badge)] min-w-[var(--chrome-badge)] place-items-center rounded-[calc(var(--chrome-badge)/2)] px-[5px] text-[length:var(--chrome-badge-font)] font-[760] text-white ${
                  badge.tone === "amber" ? "bg-amber" : "bg-red"
                }`}
              >
                {badge.count}
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}
