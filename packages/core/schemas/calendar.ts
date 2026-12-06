import { z } from "zod";

export const CalendarEventKindSchema = z.enum([
  "protected",
  "meeting",
  "review",
  "empty",
]);
export type CalendarEventKind = z.infer<typeof CalendarEventKindSchema>;

/** One entry in the narrative day panel (a story, not a grid). */
export const CalendarNarrativeItemSchema = z.object({
  itemId: z.string(),
  kind: CalendarEventKindSchema,
  timeLabel: z.string(),
  title: z.string(),
  narrative: z.string(),
  // Optional instants (2026-10-07, mobile Today calendar): ISO start/end so a client can place "next" and free windows.
  startsAt: z.string().optional(),
  endsAt: z.string().optional(),
  allDay: z.boolean().optional(),
});
export type CalendarNarrativeItem = z.infer<typeof CalendarNarrativeItemSchema>;

/** The whole day panel: headline, summary prose, then the storyline. */
export const CalendarDaySchema = z.object({
  dayLabel: z.string(),
  headline: z.string(),
  summary: z.string(),
  items: z.array(CalendarNarrativeItemSchema),
  whyNote: z.string(),
});
export type CalendarDay = z.infer<typeof CalendarDaySchema>;
