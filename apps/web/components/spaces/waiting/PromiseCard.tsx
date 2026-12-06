"use client";

import { useState } from "react";
import type { WaitingItem } from "@xaviour/core/schemas";
import { CardTransition } from "@/components/ui/CardTransition";
import type { Dict } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";

const AGING_CHIP = {
  calm: "bg-green-soft text-green",
  warming: "bg-amber-soft text-amber",
  overdue: "bg-red-soft text-red",
} as const;

function headline(item: WaitingItem, p: Dict["waiting"]["promise"], dateFmt: string): string {
  const first = item.counterpart.name.split(" ")[0] ?? "";
  // No explicit timeframe from them → never phrase a deadline; the soft review is internal.
  if (item.softReview) return item.softReview.due ? p.headlineSoftDue(item.softReview.days, first) : p.headlineSoftOpen(first);
  const at = new Date(item.nextStep.at);
  const day = at.toLocaleDateString(dateFmt, { weekday: "long" });
  const time = at.toLocaleTimeString(dateFmt, { hour: "2-digit", minute: "2-digit" });
  if (item.aging === "overdue") return p.headlineOverdue(first);
  return p.headlineUntil(first, day, time);
}

type Props = {
  items: WaitingItem[];
  onApprove: (item: WaitingItem, escalation: boolean) => void;
};

/** "Someone owes you" card (.promise-card in the lock), led by the most pressing item. */
export function PromiseCard({ items, onApprove }: Props) {
  const [showDraft, setShowDraft] = useState(false);
  const { t, fmt, language } = useT();
  const p = t.waiting.promise;
  const dateFmt = language === "en" ? "en-GB" : fmt; // English keeps its established en-GB weekday/time format
  /** "Keep waiting" on a soft-review item — session UI state only; any real reply resets the item itself. */
  const [keptWaiting, setKeptWaiting] = useState<Set<string>>(new Set());
  const primary = items[0];
  const rest = items.slice(1);
  if (!primary) return null;
  const acted = primary.state !== "watching";

  return (
    <article className="min-h-[330px] rounded-[28px] border border-line bg-white/84 p-[26px] shadow-[0_18px_52px_rgba(25,29,35,.075)] backdrop-blur-[24px]">
      <div className="flex items-center gap-2 text-[10px] font-[750] uppercase tracking-[.085em] text-blue">
        <i className="h-[7px] w-[7px] rounded-full bg-current shadow-[0_0_0_5px_var(--blue-soft)]" />
        {p.eyebrow}
      </div>
      <h2 className="mb-0 mt-[21px] text-[31px] leading-[1.06] tracking-[-.045em]">
        {headline(primary, p, dateFmt)}
      </h2>
      <p className="mb-0 mt-[13px] text-[14.5px] leading-[1.58] text-muted">{primary.narrative}</p>

      <div className="mt-[25px] grid gap-[13px] border-t border-line pt-5">
        <PathStep dot="✓" title={p.stepUnderstood} sub={primary.subject} />
        <PathStep
          dot="…"
          title={p.stepWatching}
          sub={p.stepWatchingSub}
        />
        {primary.softReview ? (
          <PathStep
            dot={primary.softReview.due ? "!" : "~"}
            title={primary.softReview.due ? p.stepSoftDue(primary.softReview.days) : p.stepSoftOpen}
            sub={acted ? p.approvedQueued : primary.softReview.due ? p.softSubDue : p.softSubOpen}
          />
        ) : (
          <PathStep
            dot={String(new Date(primary.nextStep.at).getDate())}
            title={new Date(primary.nextStep.at).toLocaleString(dateFmt, {
              weekday: "long",
              hour: "2-digit",
              minute: "2-digit",
            })}
            sub={acted ? p.approvedQueued : primary.nextStep.description}
          />
        )}
      </div>

      {!acted && (
        <CardTransition transitionKey={`draft-${primary.waitingId}-${primary.state}`}>
          <div className="mt-4 border-t border-line pt-4">
            {primary.softReview?.due && !keptWaiting.has(primary.waitingId) ? (
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setShowDraft(true)} className="h-[36px] rounded-[12px] border-0 bg-ink px-4 text-[11.5px] font-[680] text-white">{p.followUp}</button>
                <button type="button" onClick={() => setKeptWaiting((k) => new Set(k).add(primary.waitingId))} className="h-[36px] rounded-[12px] border border-line bg-white px-4 text-[11.5px] font-[670] text-ink-2">{p.keepWaiting}</button>
                <span className="ml-auto text-[10px] text-faint">{p.followUpHint}</span>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setShowDraft((s) => !s)}
                className="border-0 bg-transparent p-0 text-[11.5px] font-[650] text-muted hover:text-ink"
              >
                {showDraft ? p.hideNudge : primary.softReview ? p.draftAnyway : p.viewNudge}
              </button>
            )}
            <div
              className={`grid transition-[grid-template-rows] duration-[340ms] ease-spring ${
                showDraft ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
              }`}
            >
              <div className="overflow-hidden">
                <blockquote className="mx-0 mb-0 mt-3 rounded-2xl border border-line bg-paper-2 p-[14px] text-[12.5px] leading-[1.55] text-ink-2">
                  {primary.draftedNudge}
                </blockquote>
                <div className="mt-3 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onApprove(primary, false)}
                    className="h-[39px] rounded-[13px] border-0 bg-ink px-4 text-[11.5px] font-[680] text-white"
                  >
                    {p.approveNudge}
                  </button>
                  {primary.draftedEscalation && (
                    <button
                      type="button"
                      onClick={() => onApprove(primary, true)}
                      className="h-[39px] rounded-[13px] border border-line bg-amber-soft px-4 text-[11.5px] font-[670] text-amber"
                    >
                      {p.approveEscalation}
                    </button>
                  )}
                  <span className="ml-auto text-[10px] text-faint">{p.nothingSends}</span>
                </div>
              </div>
            </div>
          </div>
        </CardTransition>
      )}

      {rest.length > 0 && (
        <div className="mt-5 grid gap-[10px] border-t border-line pt-4">
          {rest.map((item) => (
            <div key={item.waitingId} className="rounded-[17px] border border-line bg-white p-[14px]">
              <div className="flex justify-between gap-3">
                <strong className="text-[12.5px]">
                  {item.counterpart.name.split(" ")[0]} · {item.subject}
                </strong>
                <span className={`grid h-[21px] shrink-0 place-items-center rounded-[10px] px-2 text-[9px] font-[730] uppercase tracking-[.07em] ${item.softReview ? (item.softReview.due ? AGING_CHIP.warming : AGING_CHIP.calm) : AGING_CHIP[item.aging]}`}>
                  {item.state !== "watching" ? p.chipQueued : item.softReview ? (item.softReview.due ? p.chipQuiet(item.softReview.days) : p.chipWatching) : p.aging[item.aging]}
                </span>
              </div>
              <p className="mb-0 mt-[5px] text-[11px] leading-[1.45] text-muted">{item.narrative}</p>
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

function PathStep({ dot, title, sub }: { dot: string; title: string; sub: string }) {
  return (
    <div className="grid grid-cols-[28px_1fr] items-start gap-[10px]">
      <div className="grid h-[27px] w-[27px] place-items-center rounded-[9px] bg-green-soft text-[10px] font-[780] text-green">
        {dot}
      </div>
      <div>
        <strong className="block text-[12.5px]">{title}</strong>
        <span className="mt-[3px] block text-[11px] leading-[1.45] text-muted">{sub}</span>
      </div>
    </div>
  );
}
