import { z } from "zod";
import { ConfidenceSchema, SourceRefSchema } from "./common";

/** One of the safe choices offered for an ambiguity. */
export const ReviewChoiceSchema = z.object({
  key: z.string(),
  label: z.string(),
  lead: z.string(),
  detail: z.string(),
});
export type ReviewChoice = z.infer<typeof ReviewChoiceSchema>;

export const ReviewStateSchema = z.enum(["open", "answered", "dismissed"]);
export type ReviewState = z.infer<typeof ReviewStateSchema>;

/** An item the classifier could not safely infer — the user's verdict trains the model. */
export const ReviewItemSchema = z.object({
  reviewId: z.string(),
  state: ReviewStateSchema,
  /** "Name · context" line in the card header. */
  subject: z.string(),
  /** Why it stopped ("Two possible attachments matched the request"). */
  reason: z.string(),
  question: z.string(),
  narrative: z.string(),
  confidence: ConfidenceSchema,
  /** The single evidence sentence shown on the card. */
  evidence: z.string(),
  choices: z.array(ReviewChoiceSchema).min(2),
  /**
   * UAT pass 1 (2026-08-15): plain-language layer. `belief` = what Xaviour
   * thinks the message means; `recommendation` = its outcome in plain words;
   * `why` = one short expandable explanation. choices[0] is the primary
   * confirmation; choices[1..] are the 1–2 contextual corrections.
   */
  belief: z.string().optional(),
  recommendation: z.string().optional(),
  why: z.string().optional(),
  /** Whether "Handle messages like this the same way next time?" applies after a correction. */
  learnable: z.boolean().optional(),
  /** Short pill: "needs action" · "Reference" · "genuine ambiguity" (UAT pass 2). */
  thinks: z.string().optional(),
  /** Short line under the sender: "Today · payment due in 5 days". */
  meta: z.string().optional(),
  sourceRef: SourceRefSchema,
  verdict: z
    .object({ choiceKey: z.string(), answeredAt: z.iso.datetime() })
    .optional(),
});
export type ReviewItem = z.infer<typeof ReviewItemSchema>;

/** Richer context revealed when a Review card is opened (fetched on demand, bounded, never stored). */
export const ReviewDetailSchema = z.object({
  reviewId: z.string(),
  title: z.string(),
  summary: z.string(),
  /** Bounded excerpt of the original message. */
  excerpt: z.string(),
  /** Other messages in the same thread (newest first, ≤5). */
  thread: z.array(z.object({ id: z.string(), from: z.string(), subject: z.string(), receivedAt: z.iso.datetime(), sentByMe: z.boolean() })),
  /** Earlier messages from the same sender (≤3). */
  previous: z.array(z.object({ id: z.string(), subject: z.string(), receivedAt: z.iso.datetime() })),
  openOriginalUrl: z.string(),
  replyUrl: z.string(),
});
export type ReviewDetail = z.infer<typeof ReviewDetailSchema>;

/** A recorded user verdict — persists and changes future behaviour (guardrail 6). */
export const CorrectionSchema = z.object({
  correctionId: z.string(),
  reviewId: z.string(),
  choiceKey: z.string(),
  choiceLabel: z.string(),
  recordedAt: z.iso.datetime(),
});
export type Correction = z.infer<typeof CorrectionSchema>;
