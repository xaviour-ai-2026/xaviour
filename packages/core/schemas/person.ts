import { z } from "zod";
import { ProvenanceSchema } from "./common";

/** The know-block kinds shown on a People card. */
export const PersonFactKindSchema = z.enum([
  "owes",
  "prefers",
  "promise",
  "context",
  "posture",
]);
export type PersonFactKind = z.infer<typeof PersonFactKindSchema>;

/** A single remembered fact, always with provenance (ARCHITECTURE §8: all edges carry provenance). */
export const PersonFactSchema = z.object({
  factId: z.string(),
  kind: PersonFactKindSchema,
  label: z.string(),
  value: z.string(),
  provenance: ProvenanceSchema,
});
export type PersonFact = z.infer<typeof PersonFactSchema>;

export const CadenceHealthSchema = z.enum(["healthy", "cooling", "overdue"]);
export type CadenceHealth = z.infer<typeof CadenceHealthSchema>;

/** Relationship memory for one person. */
export const PersonSchema = z.object({
  personId: z.string(),
  name: z.string(),
  role: z.string(),
  initials: z.string().max(3),
  trustLabel: z.string(),
  narrative: z.string(),
  cadence: z.object({
    health: CadenceHealthSchema,
    description: z.string(),
  }),
  facts: z.array(PersonFactSchema),
  /** UAT pass 1: retrieval-first People. Optional so seeds keep validating. */
  email: z.string().optional(),
  domain: z.string().optional(),
  messageCount: z.number().int().nonnegative().optional(),
  lastSeenAt: z.iso.datetime().optional(),
  /** Which default shelves this person belongs on. */
  shelves: z.array(z.enum(["recent", "frequent", "waiting_on", "needs_attention"])).optional(),
  /** UAT pass 2 — relationship universe context (all derived locally from history). */
  strength: z.number().min(0).max(100).optional(),
  repliedThreads: z.number().int().nonnegative().optional(),
  company: z.string().optional(),
  topics: z.array(z.string()).optional(),
  openState: z.enum(["waiting", "attention", "none"]).optional(),
  favourite: z.boolean().optional(),
  kind: z.enum(["person", "organisation", "institution", "service"]).optional(),
});
export type Person = z.infer<typeof PersonSchema>;
