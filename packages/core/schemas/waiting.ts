import { z } from "zod";
import { PersonRefSchema, SourceRefSchema } from "./common";

export const WaitingDirectionSchema = z.enum(["owed_to_you", "you_owe"]);
export type WaitingDirection = z.infer<typeof WaitingDirectionSchema>;

/** Aging drives the calm / warming / overdue bar in the Waiting space. */
export const WaitingAgingSchema = z.enum(["calm", "warming", "overdue"]);
export type WaitingAging = z.infer<typeof WaitingAgingSchema>;

export const WaitingStateSchema = z.enum(["watching", "nudged", "escalated", "resolved"]);
export type WaitingState = z.infer<typeof WaitingStateSchema>;

/** A commitment being watched in either direction. */
export const WaitingItemSchema = z.object({
  waitingId: z.string(),
  direction: WaitingDirectionSchema,
  state: WaitingStateSchema,
  aging: WaitingAgingSchema,
  counterpart: PersonRefSchema,
  subject: z.string(),
  narrative: z.string(),
  waitingSince: z.iso.datetime(),
  /** When and under what condition Xaviour acts next ("Tomorrow 11:00 if silent"). */
  nextStep: z.object({
    at: z.iso.datetime(),
    description: z.string(),
  }),
  /**
   * Soft review (2026-08-19): set ONLY when the counterpart gave no timeframe.
   * `at` is an internal review point (7 days), NOT a deadline — the UI must never
   * show it as a due date or as overdue. `due` flips once it passes with no update.
   */
  softReview: z.object({ at: z.iso.datetime(), days: z.number().int().positive(), due: z.boolean() }).optional(),
  /** Pre-drafted nudge — proposal only; nothing sends without approval. */
  draftedNudge: z.string(),
  draftedEscalation: z.string().optional(),
  sourceRef: SourceRefSchema,
});
export type WaitingItem = z.infer<typeof WaitingItemSchema>;
