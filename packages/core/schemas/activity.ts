import { z } from "zod";
import { SourceRefSchema } from "./common";

export const ActivityKindSchema = z.enum([
  "archived",
  "filed",
  "muted",
  "drafted",
  "protected",
  "tracked",
]);
export type ActivityKind = z.infer<typeof ActivityKindSchema>;

/**
 * One agent action in the glass box. Every action carries its reasoning and
 * is undoable for 30 days (guardrail 3).
 */
export const ActivityEventSchema = z.object({
  activityId: z.string(),
  kind: ActivityKindSchema,
  action: z.string(),
  reasoning: z.string(),
  occurredAt: z.iso.datetime(),
  /** How many underlying mail items this action covered (drives undo's effect). */
  itemCount: z.number().int().positive(),
  undoable: z.boolean(),
  undone: z.boolean(),
  agent: z.string(),
  sourceRefs: z.array(SourceRefSchema),
});
export type ActivityEvent = z.infer<typeof ActivityEventSchema>;
