import { z } from "zod";

/** Numbers behind the hero line and the agent status chip. */
export const TodaySummarySchema = z.object({
  dayLabel: z.string(),
  messagesUnderstood: z.number().int().nonnegative(),
  handledQuietly: z.number().int().nonnegative(),
  agentStatus: z.string(),
  /**
   * Header health (additive, 2026-08-18): the permanent chip shows only this;
   * the detailed telemetry (agentStatus, counts, sync) lives in its popover.
   */
  health: z.enum(["up_to_date", "indexing", "issue"]).optional(),
  healthLabel: z.string().optional(),
  /** Detail lines for the status popover — index/handled/sync information. */
  statusDetail: z.array(z.string()).optional(),
  /**
   * Sync lifecycle (additive, 2026-09-22): the server never blocks a request on a Gmail
   * sync any more, so the client must know whether the data it holds is real.
   *   cold    — no snapshot has ever been built for this user; every list is empty because
   *             nothing has been read yet, NOT because the mailbox is empty. Keep polling.
   *   syncing — a snapshot exists and a refresh is running in the background. Keep polling.
   *   failed  — the last sync failed (reason in statusDetail); the server retries after a
   *             back-off. Data shown is the last good snapshot, or none when still cold.
   *   ready   — the snapshot is current.
   */
  syncPhase: z.enum(["cold", "syncing", "failed", "ready"]).optional(),
});
export type TodaySummary = z.infer<typeof TodaySummarySchema>;
