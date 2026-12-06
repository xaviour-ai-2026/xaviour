import { z } from "zod";

export const TidyStatusSchema = z.enum(["safe", "watching", "review"]);
export type TidyStatus = z.infer<typeof TidyStatusSchema>;

export const TidyToneSchema = z.enum(["green", "blue", "amber", "violet", "gray"]);
export type TidyTone = z.infer<typeof TidyToneSchema>;

/** One row of "Today's tidy plan" (proposed, reversible, never a delete). */
export const TidyPlanItemSchema = z.object({
  tidyId: z.string(),
  title: z.string(),
  detail: z.string(),
  status: TidyStatusSchema,
  glyph: z.string(),
  tone: TidyToneSchema,
  done: z.boolean(),
});
export type TidyPlanItem = z.infer<typeof TidyPlanItemSchema>;

/** UAT pass 1: real reversible clean-up. A preview is a dry-run over the live decision engine. */
export const TidyPreviewSchema = z.object({
  batchId: z.string(),
  lane: z.enum(["safe_noise", "reference"]),
  poolSize: z.number().int().nonnegative(),
  ready: z.number().int().nonnegative(),
  heldForReview: z.number().int().nonnegative(),
  protectedCount: z.number().int().nonnegative(),
  samples: z.array(z.object({ sender: z.string(), subject: z.string() })),
});
export type TidyPreview = z.infer<typeof TidyPreviewSchema>;

/** One executed (or undone) clean-up batch — the undo history. */
export const TidyHistoryEntrySchema = z.object({
  auditId: z.string(),
  at: z.iso.datetime(),
  action: z.string(),
  itemCount: z.number().int().nonnegative(),
  undoneAt: z.iso.datetime().optional(),
  undoOfAuditId: z.string().optional(),
  note: z.string().optional(),
});
export type TidyHistoryEntry = z.infer<typeof TidyHistoryEntrySchema>;

/** Tidy V2: a friendly category of safe noise, counted from real index classification only. */
export const TidyCategorySchema = z.object({
  key: z.enum(["promotions", "newsletters", "expired"]),
  label: z.string(),
  count: z.number().int().nonnegative(),
});
export type TidyCategory = z.infer<typeof TidyCategorySchema>;

/** "Protected" summary (product pass 2026-09-06): what the engine keeps out of a cleanup, by consequence family. */
export const TidyProtectedGroupSchema = z.object({
  key: z.enum(["records", "financial", "security", "travel", "renewals", "conversations", "current", "other"]),
  label: z.string(),
  count: z.number().int().nonnegative(),
});
export type TidyProtectedGroup = z.infer<typeof TidyProtectedGroupSchema>;

/** A sender that keeps producing noise: historical volume + how Xaviour treats it today. */
export const RecurringNoiseSchema = z.object({
  sender: z.string(),
  count: z.number().int().nonnegative(),
  /** quietly_filed = a learned rule files it · ready = the cleanup will archive it · left_alone = held by a guardrail. */
  treatment: z.enum(["quietly_filed", "ready", "left_alone"]).default("ready"),
});
export type RecurringNoise = z.infer<typeof RecurringNoiseSchema>;

export const TidyPlanSchema = z.object({
  itemsUnderstood: z.number().int().nonnegative(),
  safeToTidy: z.number().int().nonnegative(),
  items: z.array(TidyPlanItemSchema),
  /** V2: the ONE number the user approves, split into human categories. */
  categories: z.array(TidyCategorySchema).default([]),
  /** 3–5 representative sender names from the safe set ("See examples"). */
  examples: z.array(z.string()).default([]),
  /** Top recurring senders in the safe set. */
  recurring: z.array(RecurringNoiseSchema).default([]),
  /** What the cleanup would archive, by sender, with up to two sample subjects each (Brief page "Review cleanup"). */
  batch: z.array(z.object({ sender: z.string(), count: z.number().int().nonnegative(), subjects: z.array(z.string()).max(2) })).optional(),
  /** Protected families the cleanup leaves alone (counts of inbox candidates the engine held). */
  protectedGroups: z.array(TidyProtectedGroupSchema).default([]),
  /** "Keep my inbox tidy": newly indexed mail the engine rates HIGH safe noise is filed quietly. */
  continuousTidy: z.boolean().default(false),
});

/**
 * Tidy V2 background job — the ONE decision the user made, and how far the
 * pump has taken it. Counts only; the message ids stay server-side.
 */
export const TidyJobSchema = z.object({
  jobId: z.string(),
  status: z.enum(["running", "complete", "cancelled", "undoing", "undone"]),
  approved: z.number().int().nonnegative(),
  moved: z.number().int().nonnegative(),
  /** Held by the gate: guardrail holds + the subset parked in Review (`review`). */
  skipped: z.number().int().nonnegative(),
  /** ⊆ skipped — genuine pending decisions now waiting in Review. */
  review: z.number().int().nonnegative().default(0),
  failed: z.number().int().nonnegative(),
  restored: z.number().int().nonnegative(),
  startedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().optional(),
  undoneAt: z.iso.datetime().optional(),
  /** Release 110: this cleanup moved mail to Gmail's Trash (not the Tidy label). Absent for an archive. */
  trash: z.boolean().optional(),
  /** Trash cleanups only: moved messages an Undo could not bring back because Gmail had already deleted them. */
  lost: z.number().int().nonnegative().optional(),
  /** Who started it (0018): a clean-up the user clicked, Auto Handle, or a row that predates provenance. */
  origin: z.enum(["manual", "continuous", "legacy"]).optional(),
  /** How it ended (0018): a job with failed or unresolved items is never plain "completed". */
  outcome: z.enum(["completed", "completed_with_issues", "failed", "unknown"]).optional(),
});
export type TidyJob = z.infer<typeof TidyJobSchema>;
export type TidyPlan = z.infer<typeof TidyPlanSchema>;

/** One message a cleanup kept back, with its stored reason in plain words (tidyJobItems). Ids only; no body. */
export const TidyHeldItemSchema = z.object({
  messageId: z.string(),
  kind: z.enum(["review", "held", "failed"]),
  reason: z.string(),
  sender: z.string().optional(),
  subject: z.string().optional(),
});
export type TidyHeldItem = z.infer<typeof TidyHeldItemSchema>;
