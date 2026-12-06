"use client";

import type { ActivityEvent } from "@xaviour/core/schemas";
import { useT } from "@/lib/i18n/client";

export const ACTIVITY_KIND = {
  archived: { glyph: "▣", cls: "bg-green-soft text-green" },
  filed: { glyph: "▤", cls: "bg-blue-soft text-blue" },
  muted: { glyph: "⌁", cls: "bg-amber-soft text-amber" },
  drafted: { glyph: "✎", cls: "bg-violet-soft text-violet" },
  protected: { glyph: "◈", cls: "bg-blue-soft text-blue" },
  tracked: { glyph: "◉", cls: "bg-violet-soft text-violet" },
} as const;

/** `locale`: callers pass "en-GB" for English (the established format) or the resolved Intl locale. */
export const timeLabel = (iso: string, locale = "en-GB") =>
  new Date(iso).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });

const dayLabel = (iso: string, locale: string) =>
  new Date(iso).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long" });

type Props = {
  events: ActivityEvent[];
  onUndo: (e: ActivityEvent) => void;
};

/**
 * Full day-grouped agent history with undo — the glass box (guardrail 3),
 * shown in the "tidy history" sheet.
 */
export function ActivityHistory({ events, onUndo }: Props) {
  const { t, fmt, language } = useT();
  const h = t.tidy.history;
  const dateFmt = language === "en" ? "en-GB" : fmt;
  const sorted = [...events].sort(
    (a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime(),
  );
  const groups = sorted.reduce<Array<{ day: string; items: ActivityEvent[] }>>((acc, e) => {
    const day = dayLabel(e.occurredAt, dateFmt);
    const g = acc.find((x) => x.day === day);
    if (g) g.items.push(e);
    else acc.push({ day, items: [e] });
    return acc;
  }, []);

  return (
    <div>
      {groups.map((group) => (
        <section key={group.day} className="mb-4">
          <h3 className="mb-2 mt-0 text-[9.5px] font-[750] uppercase tracking-[.09em] text-faint">
            {group.day}
          </h3>
          <div className="grid gap-[10px]">
            {group.items.map((e) => {
              const kind = ACTIVITY_KIND[e.kind];
              return (
                <article
                  key={e.activityId}
                  className={`grid grid-cols-[36px_1fr_auto] items-start gap-3 rounded-[17px] border border-line bg-white p-[14px] ${
                    e.undone ? "opacity-50" : ""
                  }`}
                >
                  <span className={`grid h-8 w-8 place-items-center rounded-[10px] text-[14px] ${kind.cls}`}>
                    {kind.glyph}
                  </span>
                  <div className="min-w-0">
                    <strong className="block text-[12.5px]">{e.action}</strong>
                    <p className="mb-0 mt-[5px] text-[11.5px] leading-[1.5] text-muted">{e.reasoning}</p>
                    <span className="mt-[7px] block text-[10px] text-faint">
                      {h.agent(e.agent)} · {timeLabel(e.occurredAt, dateFmt)}
                      {e.undone ? h.restoredSuffix : ""}
                    </span>
                  </div>
                  {e.undone ? (
                    <span className="text-[10.5px] font-[660] text-green">{h.restored}</span>
                  ) : (
                    <button
                      type="button"
                      disabled={!e.undoable}
                      onClick={() => onUndo(e)}
                      className="border-0 bg-transparent p-0 text-[10.5px] font-[660] text-blue disabled:text-faint"
                    >
                      {h.undo}
                    </button>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
