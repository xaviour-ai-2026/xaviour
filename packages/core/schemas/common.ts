import { z } from "zod";

/**
 * Shared building blocks for the API contract.
 * ARCHITECTURE.md guardrail 7: mail is referenced by provider message /
 * conversation id + sender — never by folder path, never by stored body.
 */

export const SourceRefSchema = z.object({
  providerMessageId: z.string(),
  providerConversationId: z.string(),
  sender: z.string(),
  receivedAt: z.iso.datetime(),
});
export type SourceRef = z.infer<typeof SourceRefSchema>;

/** Guardrail: every surfaced fact explains where it was learned. */
export const ProvenanceSchema = z.object({
  learnedFromMessages: z.number().int().positive(),
  lastConfirmedAt: z.iso.datetime(),
  sourceRef: SourceRefSchema.optional(),
});
export type Provenance = z.infer<typeof ProvenanceSchema>;

/** Compact person summary embedded in items (full record via getPeople). */
export const PersonRefSchema = z.object({
  personId: z.string(),
  name: z.string(),
  role: z.string(),
  initials: z.string().max(3),
});
export type PersonRef = z.infer<typeof PersonRefSchema>;

/** 0–100, as shown in the "Why this recommendation" sheet. */
export const ConfidenceSchema = z.number().min(0).max(100);
