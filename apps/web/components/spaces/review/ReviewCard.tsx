"use client";

import { useState } from "react";
import type { ReviewItem } from "@xaviour/core/schemas";
import { toast } from "@/components/ui/Toast";
import { isStaleReview } from "@/lib/data/errors";
import { useT } from "@/lib/i18n/client";

type Props = {
  item: ReviewItem;
  active: boolean;
  /** Clicking the card body reveals richer context in the side panel. */
  onOpen: () => void;
  /** Resolves true once the server accepted the verdict; false = stay on the choices (or the card is being removed as stale). */
  onAnswer: (choiceKey: string, label: string) => Promise<boolean>;
  /** The explicit second confirmation — the only path that creates a durable rule. */
  onLearn: (choiceKey: string) => Promise<void>;
  /** Learn prompt settled (either way) → parent may fade this card out. */
  onSettled: () => void;
};

/**
 * One Review card (UAT pass 2 — locked). Answers three things in plain words:
 *   1. what Xaviour thinks this means   (pill + belief)
 *   2. why it is uncertain              (reason)
 *   3. what I can do immediately        (context-specific quick actions)
 * First click resolves this item only; then the lightweight "same way next
 * time?" prompt — only "Yes, learn this" persists a rule. No implementation
 * terms (confidence, family, Option N, signal names). Web is button-first;
 * the swipe hint is for a later mobile build.
 */
export function ReviewCard({ item: r, active, onOpen, onAnswer, onLearn, onSettled }: Props) {
  const c = useT().t.review.card;
  const [answered, setAnswered] = useState<{ key: string; label: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [learn, setLearn] = useState<"idle" | "saving" | "done">("idle");
  const primary = r.choices[0]!;
  const others = r.choices.slice(1, 3);
  const belief = r.belief ?? r.question;
  const why = r.why ?? r.evidence;
  const thinks = r.thinks ?? r.reason;

  // No optimistic success (2026-09-06): the buttons lock while the verdict is in flight and the card
  // only shows "Got it" after the server accepted it; a refused verdict returns to the choices.
  const choose = async (key: string, label: string) => {
    setSaving(true);
    const ok = await onAnswer(key, label).catch(() => false);
    setSaving(false);
    if (ok) setAnswered({ key, label });
  };
  const settle = async (yes: boolean) => {
    if (!answered) return;
    if (yes) {
      setLearn("saving");
      // A failed save never leaves the button on "Saving…": a stale card fades out (the parent already
      // told the user and is refreshing), any other failure returns to the prompt so they can retry.
      try { await onLearn(answered.key); toast(c.learnedToast); }
      catch (e) { if (isStaleReview(e)) { setLearn("done"); setTimeout(onSettled, 900); } else setLearn("idle"); return; }
    }
    else toast(c.appliedOnceToast);
    setLearn("done");
    setTimeout(onSettled, 900);
  };

  return (
    <article
      onClick={onOpen}
      className={`relative cursor-pointer overflow-hidden rounded-[24px] border bg-white p-[20px_22px] shadow-[0_12px_34px_rgba(22,31,55,.08)] transition-all ${active ? "border-[rgba(18,101,242,.35)]" : "border-line hover:border-[rgba(18,101,242,.22)]"} ${learn === "done" ? "opacity-50" : ""}`}
    >
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="truncate text-[13.5px] font-[800]">{r.subject}</div>
          <div className="mt-[2px] truncate text-[11.5px] text-muted">{r.meta ?? r.reason}</div>
        </div>
        <span className="whitespace-nowrap rounded-full bg-[#f1f5ff] px-[11px] py-2 text-[11.5px] font-[800] text-[#275ac4]">{c.thinks(thinks)}</span>
      </div>
      <h2 className="mb-[5px] mt-[15px] text-[clamp(20px,2vw,25px)] leading-[1.15] tracking-[-.025em]">{belief}</h2>
      <p className="mb-0 text-[13.5px] leading-[1.45] text-muted">{why}</p>

      {!answered ? (
        <div className="mt-[15px] flex flex-wrap gap-[9px]" onClick={(e) => e.stopPropagation()}>
          <button type="button" disabled={saving} onClick={() => void choose(primary.key, primary.label)} className="h-[42px] rounded-[13px] border-0 bg-ink px-[14px] text-[12.5px] font-[750] text-white disabled:opacity-60">{saving ? c.saving : primary.label}</button>
          {others.map((c, i) => (
            <button key={c.key} type="button" disabled={saving} title={c.detail} onClick={() => void choose(c.key, c.label)}
              className={`h-[42px] rounded-[13px] border px-[14px] text-[12.5px] font-[750] disabled:opacity-60 ${i === 0 ? "border-[#dfe9ff] bg-[#edf4ff] text-[#2258c7]" : "border-line bg-white text-ink-2"}`}>
              {c.label}
            </button>
          ))}
        </div>
      ) : (
        <div className="mt-[14px] rounded-[15px] border border-[#e8edf6] bg-[#f7f9fd] p-[14px]" onClick={(e) => e.stopPropagation()}>
          <strong className="block text-[13px]">{c.gotIt(answered.label)}</strong>
          {r.learnable !== false && learn !== "done" && (
            <>
              <span className="mt-1 block text-[12.5px] text-muted">{c.sameWayNextTime}</span>
              <div className="mt-2 flex gap-2">
                <button type="button" disabled={learn === "saving"} onClick={() => void settle(true)} className="h-9 rounded-xl border-0 bg-ink px-3 text-[12px] font-[750] text-white disabled:opacity-60">{learn === "saving" ? c.saving : c.yesLearn}</button>
                <button type="button" onClick={() => void settle(false)} className="h-9 rounded-xl border border-line bg-white px-3 text-[12px] font-[750] text-ink-2">{c.justThisOne}</button>
              </div>
            </>
          )}
          {(r.learnable === false || learn === "done") && <span className="mt-1 block text-[12px] text-muted">{learn === "done" ? c.done : c.thisOneOnly}</span>}
        </div>
      )}
      <div className="mt-[9px] text-right text-[10.5px] text-faint">{c.hint}</div>
    </article>
  );
}
