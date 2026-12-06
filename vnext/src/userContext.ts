/**
 * Confirmed user context from structured corrections (client projection v1): what the user told Xaviour about who owns
 * a Situation and who wrote a message. Content-free: ids, closed codes and times only. Written only by src/corrections.ts,
 * read by src/attention.ts. Nothing here changes a relationship class, a trust rule, a sender's standing or what may be
 * sent: a correction speaks for one Situation (or one message), never for a sender, an address or a category.
 */

/**
 * The user's latest ownership statement on one Situation.
 *   mine          "This is mine": the user owns the next move. Raises only.
 *   someone_else  "Someone else owns this": followed, not in front of the user. Holds only while the Situation's
 *                 evidence is exactly what the user saw (`eventIds`); anything new is judged afresh.
 *   flagged       "Xaviour got this wrong": put back in front of the user to say what is right. Raises only.
 */
export type OwnershipClaim = "mine" | "someone_else" | "flagged";
/** Closed list: which part of the card the user says was wrong. Recorded for evaluation; it changes nothing by itself. */
export const WRONG_ASPECTS = ["owner", "importance", "timing", "grouping", "summary", "other"] as const;
export type WrongAspect = (typeof WRONG_ASPECTS)[number];
/** The short reason a client shows for each aspect, after "Xaviour got this wrong". Optional: the tap alone is enough. */
export const WRONG_ASPECT_LABEL: Record<WrongAspect, string> = { owner: "Wrong person", importance: "Wrong importance", timing: "Wrong time", grouping: "Wrong grouping", summary: "Wrong summary", other: "Something else" };

export interface ClaimRecord { kind: OwnershipClaim; at: string; eventIds: string[]; aspect?: WrongAspect }

/**
 * "It was me" on a sign-in alert naming one incident reference (src/incident.ts): the mailbox, the sender organisation,
 * the reference, the notice families the user saw, the day it lapses, the alerts answered and the messages the card
 * held then (ids only: an alert's wording is read from the event when needed, never copied here).
 */
export interface IncidentAck { accountId: string; org: string; ref: string; families: string[]; until: string; alerts: string[]; seen: string[] }

export class UserContext {
  /** Latest ownership statement per Situation id. A newer correction replaces it; a resolving one deletes it. */
  readonly claims = new Map<string, ClaimRecord>();
  /** Messages carrying the user's address that the user confirmed they wrote. Per event, never per address. */
  readonly authored = new Set<string>();
  /** Messages carrying the user's address that the user says they did NOT write: possible misuse, never quiet. */
  readonly notAuthored = new Set<string>();

  /** "It was me", remembered for one incident, per Situation id. Withdrawn by "Bring back"; dropped when other mail arrives. */
  readonly incidents = new Map<string, IncidentAck>();
  /** "Xaviour got this right" per Situation id: the messages the card held then. Feedback only: it changes no card. */
  readonly endorsed = new Map<string, string[]>();

  dump(): Record<string, unknown> {
    return { claims: [...this.claims.entries()], authored: [...this.authored], notAuthored: [...this.notAuthored], incidents: [...this.incidents.entries()], endorsed: [...this.endorsed.entries()] };
  }
}
