/**
 * Film scene — Review: Xaviour isn't sure → asks for your judgement → learns
 * only after explicit confirmation. Reuses the real ReviewCard verbatim; the
 * timeline presses the card's own buttons (same DOM, same states, no mock UI).
 */
"use client";

import { useEffect, useRef } from "react";
import { z } from "zod";
import { ReviewItemSchema, type ReviewItem } from "@xaviour/core/schemas";
import { ReviewCard } from "@/components/spaces/review/ReviewCard";
import { Toaster } from "@/components/ui/Toast";
import { useTimeline, atLeast } from "./useTimeline";

const PHASES = ["in", "card", "answer", "learn", "hold"] as const;
const BEATS = [
  [600, "card"],
  [1900, "answer"],
  [3400, "learn"],
  [4700, "hold"],
] as const;

/** Fictional ambiguity — consistent with the film's Brightline cast. */
const filmReview: ReviewItem = z.array(ReviewItemSchema).parse([{
  reviewId: "fr-attachment",
  state: "open",
  subject: "Amara Osei · Partner-call materials",
  meta: "Today · call on Thursday 09:30",
  reason: "Two possible attachments matched the request",
  thinks: "genuine ambiguity",
  question: "Which deck should I send?",
  belief: "Amara asked for “the latest deck” — two current files match.",
  why: "Both were updated this week. One contains internal margin notes; sending the wrong one would expose them.",
  narrative: "Two current files with equally plausible names. Xaviour paused rather than guessed.",
  confidence: 46,
  evidence: "Both files match the thread's naming and were updated this week.",
  choices: [
    { key: "partner-pdf", label: "Partner-safe PDF", lead: "Brightline-deck-v6.pdf", detail: "No internal notes. Exported yesterday." },
    { key: "working-export", label: "Working export", lead: "Deck-v6-internal.pdf", detail: "Includes internal margin notes." },
    { key: "ask-amara", label: "Ask Amara which one", lead: "One-line clarification", detail: "Costs a reply cycle, removes all risk." },
  ],
  learnable: true,
  sourceRef: { providerMessageId: "fm-401", providerConversationId: "fm-401-thread", sender: "amara@brightline.example", receivedAt: "2026-08-22T09:04:00Z" },
}])[0]!;

export function SceneReview() {
  const phase = useTimeline(BEATS, "in");
  const at = (p: (typeof PHASES)[number]) => atLeast(PHASES, phase, p);
  const zone = useRef<HTMLDivElement>(null);

  // Drive the card's own buttons — real component states, film-timed.
  useEffect(() => {
    const btns = () => [...(zone.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    if (phase === "answer") btns().find((b) => b.textContent === "Partner-safe PDF")?.click();
    if (phase === "learn") btns().find((b) => b.textContent === "Yes, learn this")?.click();
  }, [phase]);

  return (
    <div className="relative grid h-full w-full content-center justify-items-center">
      <div className={`w-[940px] ${phase === "in" ? "opacity-0" : "film-in"}`}>
        <div className="text-[13px] font-[750] uppercase tracking-[.14em] text-blue">Review</div>
        <h1 className="mb-0 mt-3 text-[40px] tracking-[-.045em]">When it isn't sure, it asks.</h1>
        <p className="mb-0 mt-3 text-[16px] text-muted">Your judgement resolves it — and Xaviour learns only if you say so.</p>
      </div>
      <div ref={zone} className={`mt-[24px] w-[940px] scale-[1.12] ${at("card") ? "film-in-2" : "opacity-0"}`} style={{ transformOrigin: "top center" }}>
        <ReviewCard
          item={filmReview}
          active
          onOpen={() => {}}
          onAnswer={async () => true}
          onLearn={() => new Promise((r) => setTimeout(r, 450))}
          onSettled={() => {}}
        />
      </div>
      <Toaster />
    </div>
  );
}
