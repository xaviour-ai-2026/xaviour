/**
 * Server-side pipeline types: the shapes messages take on their way from
 * Gmail to the UI snapshot. Pipeline order (locked this session):
 * Gmail REST → normalize → pseudonymize → AIProvider (rules) → re-identify → UI.
 */

/** A Gmail message reduced to what the pipeline needs. Raw payload is dropped. */
export interface NormalizedMessage {
  id: string;
  threadId: string;
  from: { name: string; email: string };
  to: string[];
  subject: string;
  snippet: string;
  /** Plain-text body, truncated to a few KB — never the full raw payload. */
  bodyText: string;
  receivedAt: string; // ISO datetime
  labelIds: string[];
  hasListUnsubscribe: boolean;
  isFromNoReply: boolean;
  isSentByMe: boolean;
  /** Attachment filenames only (never content) — lets an attachment-only ticket say where it is. */
  attachmentNames?: string[];
}

/** Same message with PII replaced by stable tokens — the ONLY shape AIProvider sees. */
export interface PseudonymizedMessage {
  id: string;
  threadId: string;
  /** e.g. "PERSON_3" */
  fromToken: string;
  fromDomain: string; // bare domain kept — needed for sender-type rules, not identifying alone
  subject: string;
  bodyText: string;
  receivedAt: string;
  hasListUnsubscribe: boolean;
  isFromNoReply: boolean;
  isSentByMe: boolean;
}

export type MessageCategory =
  | "decision" // human asked something that needs a call from the user
  | "review" // ambiguous — needs the user's verdict
  | "signal_otp"
  | "signal_security" // account-security event (sign-in, password, device, permission) — proactive, never noise
  | "signal_delivery" // parcel dispatched / out for delivery / delivered
  | "signal_flight"
  | "signal_reservation"
  | "signal_renewal" // renewal / upcoming charge / deadline / price change — proactive, never noise
  | "newsletter"
  | "promo"
  | "notification" // automated non-promotional (receipts, alerts)
  | "personal" // human mail with no action detected
  | "other";

/** AIProvider output per message. All strings may contain pseudonym tokens. */
export interface ClassifiedMessage {
  messageId: string;
  category: MessageCategory;
  confidence: number; // 0–100
  /** Rule names that fired — becomes the "why" evidence in the UI. */
  reasons: string[];
  /** Category-specific extracted fields (flight number, venue, question text…). */
  extracted: Record<string, string>;
}
