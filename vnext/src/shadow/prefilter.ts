/**
 * Deterministic pre-filter for the shadow (Phase 3A): which messages may go to a model at all.
 * Mirrors apps/web/server/pipeline/indexer.ts classifyMetadata line for line, importing only the two
 * regex modules it depends on. It is copied rather than imported so that the shadow never loads
 * server/google/gmail.ts (which the indexer imports and which holds the write helpers). Drift between
 * this copy and the original is a Phase 3A metric to watch, not a silent risk: prefilter.test.ts
 * compares both on a sample.
 */
import { AUTOMATED_LOCALPART_RE } from "../../../apps/web/server/google/automatedSender.ts";
import { COMMERCIAL_RE } from "../../../apps/web/server/pipeline/semantics.ts";
import type { MessageMetadata } from "../connectors/gmailAdapter.ts";

export type MetaCategory = "human" | "commercial" | "newsletter" | "promo" | "notification" | "signal_candidate" | "sent";

const PROMO_RE = /\b(sale|% off|discount|deal|offer|voucher|promo|last chance|don'?t miss)\b/i;
const SIGNAL_RE = /\b(verification|security code|one[- ]?time|otp|flight|boarding|itinerary|reservation|booking|confirmation number|e-?tickets?|tickets? for|coach|bus|train|rail|ferry)\b/i;
const SECURITY_RE = /\b(sign[- ]?in|log[- ]?in|login|account activity|new device|security alert|password (changed|reset)|terms of (use|service))\b/i;
const FREEMAIL_RE = /@(gmail|googlemail|outlook|hotmail|live|yahoo|icloud|me|proton|protonmail|gmx|web)\./i;

function isHumanSender(m: MessageMetadata): boolean {
  if (m.isFromNoReply || m.hasListUnsubscribe) return false;
  const local = m.fromEmail.split("@")[0] ?? "";
  if (AUTOMATED_LOCALPART_RE.test(local)) return false;
  if (/\(via /i.test(m.fromName)) return false;
  const nameLooksPersonal = /\s/.test(m.fromName.trim()) && m.fromName !== m.fromEmail;
  return nameLooksPersonal || FREEMAIL_RE.test(m.fromEmail);
}

/** Header-only classification: Gmail's own categories first, then the heuristics. Only "human" and "sent" reach a model. */
export function classifyMetadata(m: MessageMetadata): MetaCategory {
  if (m.sentByMe) return "sent";
  if (SECURITY_RE.test(m.subject)) return "notification";
  if (SIGNAL_RE.test(m.subject)) return "signal_candidate";
  if (COMMERCIAL_RE.test(m.subject) && !PROMO_RE.test(m.subject)) return "commercial";
  const labels = m.labelIds ?? [];
  if (labels.includes("CATEGORY_PROMOTIONS")) return "promo";
  if (labels.includes("CATEGORY_SOCIAL") || labels.includes("CATEGORY_FORUMS")) return "newsletter";
  if (labels.includes("CATEGORY_UPDATES")) return "notification";
  if (labels.includes("CATEGORY_PERSONAL")) return isHumanSender(m) ? "human" : "notification";
  if (m.hasListUnsubscribe && PROMO_RE.test(m.subject)) return "promo";
  if (m.hasListUnsubscribe) return "newsletter";
  if (m.isFromNoReply) return "notification";
  // A receipt-like subject files a MACHINE sender as a notification; a person's "Invoice March" is still their message.
  return isHumanSender(m) ? "human" : "notification";
}

export const MODEL_ELIGIBLE = new Set<MetaCategory>(["human", "sent"]);
