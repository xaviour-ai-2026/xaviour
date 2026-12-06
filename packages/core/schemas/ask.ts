import { z } from "zod";

/** An inline tappable action inside a prose response. */
export const AskActionSchema = z.object({
  key: z.string(),
  label: z.string(),
  /** What confirming it would do — display copy; nothing sends without approval. */
  outcome: z.string(),
  /**
   * Ask Xaviour MVP (2026-08-19): tapping is the explicit confirmation. The server
   * keeps the proposed action under this exchange + key and executes ONLY an
   * allowlisted existing mutation (or a read-only draft) when confirmed.
   * Absent → display-only (mock / prototype).
   */
  confirmable: z.boolean().optional(),
});
export type AskAction = z.infer<typeof AskActionSchema>;

/** Known fact vs Xaviour's inference vs not enough evidence — always shown. */
export const AskGroundingSchema = z.enum(["known", "inferred", "mixed", "unknown"]);
export type AskGrounding = z.infer<typeof AskGroundingSchema>;

/**
 * Ask v2 (2026-08-19): a communication object Xaviour already understands, rendered
 * as a compact card. Kinds are a SMALL allowlist; future kinds (attachment,
 * document, external reservation, tool result) would be added here — never invented
 * by the model. `prompt` = what tapping the object asks next (e.g. disambiguation).
 */
export const AskObjectKindSchema = z.enum(["person", "thread", "waiting", "decision", "reservation", "event", "draft", "message"]);
export type AskObjectKind = z.infer<typeof AskObjectKindSchema>;
export const AskObjectSchema = z.object({
  kind: AskObjectKindSchema,
  id: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  /** Short facts ("since 14 Aug", "watching", "19:30 · Dublin"). ≤4. */
  meta: z.array(z.string()).max(4).optional(),
  threadId: z.string().optional(),
  prompt: z.string().optional(),
});
export type AskObject = z.infer<typeof AskObjectSchema>;

/** Allowlisted action kinds — each routes to an EXISTING safe flow; no new write powers. */
export const AskActionKindSchema = z.enum(["open_original", "view_thread", "keep_watching", "follow_up", "write_draft", "review_draft", "draft_anyway", "tell_more", "explain", "remind", "clear_decision", "snooze", "dismiss_once", "learn_rule", "create_event", "ask"]);
export type AskActionKind = z.infer<typeof AskActionKindSchema>;

/** What the conversation is currently about — follow-ups operate on this. */
export const AskStateSchema = z.object({
  person: z.string().optional(),
  threadId: z.string().optional(),
  subject: z.string().optional(),
  object: z.string().optional(),
  draftId: z.string().optional(),
});
export type AskState = z.infer<typeof AskStateSchema>;

export const AskResponseSchema = z.object({
  /** Answer-first line (one sentence). `prose` is the short narrative under it. Absent = prose is the whole answer. */
  lead: z.string().optional(),
  prose: z.string(),
  resultCard: z
    .object({
      label: z.string(),
      detail: z.string(),
      actions: z.array(AskActionSchema),
    })
    .optional(),
  /** Ask Xaviour MVP — all optional so mock/seed exchanges keep validating. */
  grounding: AskGroundingSchema.optional(),
  /** Supporting evidence kept behind progressive disclosure (never the whole thread). */
  evidence: z.array(z.object({ label: z.string(), detail: z.string() })).optional(),
  /** A prepared reply when the turn produced/revised one (shares the Focus Draft cache by decisionId). */
  draft: z.object({ decisionId: z.string(), subject: z.string().nullable().optional(), body: z.string(), intent: z.string().optional(), revisions: z.number().int().nonnegative() }).optional(),
  /** Ask v2: objects rendered as cards (≤6), typed suggested actions (≤4), active context. All additive. */
  objects: z.array(AskObjectSchema).max(6).optional(),
  suggestedActions: z.array(AskActionSchema.extend({ kind: AskActionKindSchema })).max(4).optional(),
  state: AskStateSchema.optional(),
  /** Economics + route for the footer and the validation report. */
  meta: z.object({
    route: z.string(),
    bedrock: z.boolean(),
    sources: z.array(z.string()),
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
    costUsd: z.number().optional(),
    latencyMs: z.number(),
  }).optional(),
});
export type AskResponse = z.infer<typeof AskResponseSchema>;

/** One user turn + Xaviour's answer in the ⌘K overlay. */
export const AskExchangeSchema = z.object({
  exchangeId: z.string(),
  userText: z.string(),
  response: AskResponseSchema,
  at: z.iso.datetime(),
});
export type AskExchange = z.infer<typeof AskExchangeSchema>;

/**
 * Quick Peek (2026-08-19): what a tapped object card shows WITHOUT starting a new
 * turn — bounded, from existing readers. Codes are masked unless explicitly revealed.
 */
export const AskPeekSchema = z.object({
  kind: AskObjectKindSchema,
  id: z.string(),
  title: z.string(),
  /** "Sender · 17 Aug" */
  subtitle: z.string(),
  summary: z.string(),
  /** Bounded excerpt of the most relevant message (masked codes unless `revealed`). */
  excerpt: z.string(),
  revealed: z.boolean(),
  /** True when the excerpt contained a code that was masked (Reveal is offered). */
  hasCode: z.boolean(),
  related: z.array(z.object({ id: z.string(), from: z.string(), at: z.string(), subject: z.string(), excerpt: z.string().optional() })).max(6),
  openUrl: z.string().optional(),
  threadId: z.string().optional(),
});
export type AskPeek = z.infer<typeof AskPeekSchema>;
