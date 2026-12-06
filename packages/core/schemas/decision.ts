import { z } from "zod";
import { ConfidenceSchema, PersonRefSchema, SourceRefSchema } from "./common";

/** One alternative offered under "Other options". */
export const DecisionAlternativeSchema = z.object({
  key: z.string(),
  title: z.string(),
  detail: z.string(),
});
export type DecisionAlternative = z.infer<typeof DecisionAlternativeSchema>;

/** One line in the "Why this recommendation" evidence sheet. */
export const DecisionReasonSchema = z.object({
  title: z.string(),
  detail: z.string(),
});
export type DecisionReason = z.infer<typeof DecisionReasonSchema>;

export const DecisionStateSchema = z.enum(["pending", "decided", "deferred"]);
export type DecisionState = z.infer<typeof DecisionStateSchema>;

/** A decision card in Today — the core product object. */
export const DecisionSchema = z.object({
  decisionId: z.string(),
  state: DecisionStateSchema,
  person: PersonRefSchema,
  urgency: z.string(),
  kicker: z.string(),
  headline: z.string(),
  narrative: z.string(),
  workSteps: z.array(z.string()),
  recommendedAction: z.object({
    title: z.string(),
    buttonLabel: z.string(),
    outcome: z.string(),
  }),
  alternatives: z.array(DecisionAlternativeSchema),
  nextUp: z.string(),
  confidence: ConfidenceSchema,
  reasons: z.array(DecisionReasonSchema),
  /** Short quoted excerpt shown as evidence; fetched just-in-time, never stored. */
  evidenceExcerpt: z.string(),
  sourceRef: SourceRefSchema,
  /** Set when state is "decided": which option was taken. */
  decidedWith: z.string().optional(),
  decidedAt: z.iso.datetime().optional(),
  /**
   * Today v7 presentation layer (locked 2026-08-17). All optional/additive so
   * seeds keep validating. Derived deterministically from real signals — never
   * prototype copy.
   */
  lead: z.string().optional(),
  context: z.string().optional(),
  chip: z.object({ tone: z.enum(["now", "soon", "calm"]), label: z.string() }).optional(),
  company: z.string().optional(),
  /** Actionable family key or "reply" / "ask" for human mail — drives contextual actions. */
  family: z.string().optional(),
  /** Brief facts (few, deterministic). */
  facts: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
  /** Contextual primary/secondary. `key` maps to an EXISTING supported state; never a new capability. */
  primary: z.object({ key: z.string(), label: z.string(), outcome: z.string(), opensOriginal: z.boolean().optional() }).optional(),
  secondary: z.object({ key: z.string(), label: z.string(), outcome: z.string(), opensOriginal: z.boolean().optional() }).optional(),
  /** True only when a real, reviewable draft exists (none today). */
  hasDraft: z.boolean().optional(),
  /**
   * Related evidence surfaced by state reconciliation (e.g. the later confirmation
   * that resolved a failed payment). Quiet links under "More" — never a new capability.
   */
  related: z.array(z.object({ label: z.string(), subject: z.string(), receivedAt: z.iso.datetime(), providerConversationId: z.string(), providerMessageId: z.string() })).optional(),
  /** Reconciliation verdict when a later message changed the situation; absent = actionable reading stands. */
  reconciled: z.object({ strength: z.enum(["confirmed", "likely"]), why: z.string() }).optional(),
  /**
   * Reply gating (2026-08-19): does this need a reply at all? Decides whether Draft
   * is offered (reply_needed), offered only on explicit request (uncertain), or
   * not at all (waiting / no_reply_needed → no model call).
   */
  replyDisposition: z.object({
    disposition: z.enum(["reply_needed", "waiting", "no_reply_needed", "uncertain"]),
    why: z.array(z.string()),
    commitment: z.object({ what: z.string(), windowLabel: z.string().optional(), dueAt: z.iso.datetime().optional(), timingEvidence: z.boolean() }).optional(),
  }).optional(),
});

/**
 * A prepared reply for the Focus Draft tab. Xaviour PREPARES only — there is no
 * send capability; `canSend` is always false until a confirmed-send layer ships.
 */
export const DraftStateSchema = z.object({
  decisionId: z.string(),
  status: z.enum(["ready", "preparing", "unavailable", "failed"]),
  subject: z.string().nullable().optional(),
  body: z.string().optional(),
  /** One sentence: what the reply is trying to accomplish. */
  intent: z.string().optional(),
  /** "AI-prepared" vs "edited by you" — kept for the UI caption and the ledger. */
  origin: z.enum(["ai", "edited", "revised"]).optional(),
  revisions: z.number().int().nonnegative().default(0),
  canSend: z.literal(false),
  note: z.string().optional(),
  usage: z.object({ inputTokens: z.number(), outputTokens: z.number(), costUsd: z.number(), latencyMs: z.number() }).optional(),
});
export type DraftState = z.infer<typeof DraftStateSchema>;

/** Focus view payload (Brief facts come from the Decision; Thread + Original fetched on demand, never stored). */
export const DecisionDetailSchema = z.object({
  decisionId: z.string(),
  thread: z.array(z.object({ id: z.string(), from: z.string(), subject: z.string(), receivedAt: z.iso.datetime(), sentByMe: z.boolean(), tag: z.string().optional() })),
  original: z.object({
    from: z.string(), to: z.string(), when: z.iso.datetime(), subject: z.string(), body: z.string(),
    /** Attachment names when the provider exposes them; empty when not fetched. */
    attachments: z.array(z.string()),
    attachmentsKnown: z.boolean(),
  }),
  /** Present only when a real draft exists — never fabricated. */
  draft: z.string().optional(),
  /** Drafting MVP (2026-08-19): the prepared reply's state. Absent = no draft path for this card. */
  draftState: z.lazy(() => DraftStateSchema).optional(),
  openInGmailUrl: z.string(),
  replyInGmailUrl: z.string(),
});
export type DecisionDetail = z.infer<typeof DecisionDetailSchema>;
export type Decision = z.infer<typeof DecisionSchema>;
