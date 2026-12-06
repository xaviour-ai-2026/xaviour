import { z } from "zod";
import { SourceRefSchema } from "./common";

/**
 * Live signals (left edge). Class 1 rule: an OTP signal NEVER carries its
 * code value — the code is fetched just-in-time via DataProvider.revealOtpCode
 * and lives only in component memory. No store, no prop drill, no log.
 */

export const SignalAlertSchema = z.enum(["none", "new"]);

/**
 * Authoritative expiry (2026-09-07, iOS Live Now). A proactive client needs to know WHEN an item
 * stops being live and HOW MUCH that time can be trusted, so the basis travels with the time:
 *   stated  — read from the source itself (a departure time, a stated due date, a calendar end).
 *   policy  — a documented product TTL for a class that genuinely expires (a sign-in code).
 *   none    — no authoritative time exists. `at` is null; a client MUST NOT show a countdown and
 *             MUST NOT invent one. Liveness for these is decided by the server on the next sync.
 * There is deliberately no default: an unparsed date yields `none`, never a fabricated timestamp.
 */
export const SignalExpirySchema = z.object({
  at: z.iso.datetime().nullable(),
  basis: z.enum(["stated", "policy", "none"]),
});
export type SignalExpiry = z.infer<typeof SignalExpirySchema>;

/**
 * Marks a signal that carries a value too sensitive to travel in the snapshot. Its PRESENCE is the
 * contract; the value never appears here and is fetched just-in-time via revealSignalValue. Today
 * the only class that qualifies is a short-lived authentication code — tracking numbers, booking
 * references and amounts are ordinary context and belong in the display-safe summary instead.
 */
export const SignalSensitiveSchema = z.object({
  kind: z.literal("code"),
  /** What the protected value is, for the reveal affordance ("Sign-in code"). Never the value. */
  label: z.string(),
});
export type SignalSensitive = z.infer<typeof SignalSensitiveSchema>;

const signalBase = {
  signalId: z.string(),
  /** Backend verification lease; hide after this even if source expiry is unknown. */
  liveUntil: z.iso.datetime().optional(),
  title: z.string(),
  /** "Security code · just now" style eyebrow. */
  typeLabel: z.string(),
  meta: z.string(),
  alert: SignalAlertSchema,
  icon: z.string(),
  sourceRef: SourceRefSchema,
  /** When the underlying source arrived (mail receipt / event read). Authoritative, never derived. */
  createdAt: z.iso.datetime(),
  /** One display-safe line. Digit runs are masked on code-bearing kinds — safe to render anywhere. */
  summary: z.string(),
  expiry: SignalExpirySchema,
  /** Present only when a protected value actually exists behind revealSignalValue. */
  sensitive: SignalSensitiveSchema.optional(),
};

export const OtpSignalSchema = z.object({
  ...signalBase,
  kind: z.literal("otp"),
  expiresAt: z.iso.datetime(),
  note: z.string(),
});
export type OtpSignal = z.infer<typeof OtpSignalSchema>;

export const FlightSignalSchema = z.object({
  ...signalBase,
  kind: z.literal("flight"),
  carrier: z.string(),
  flightNumber: z.string(),
  route: z.string(),
  departsAt: z.iso.datetime(),
  detail: z.string(),
  note: z.string(),
  tripGroup: z.string().optional(),
});
export type FlightSignal = z.infer<typeof FlightSignalSchema>;

export const ReservationSignalSchema = z.object({
  ...signalBase,
  kind: z.literal("reservation"),
  venue: z.string(),
  detail: z.string(),
  note: z.string(),
  tripGroup: z.string().optional(),
});
export type ReservationSignal = z.infer<typeof ReservationSignalSchema>;

/**
 * Imminent calendar event (real Google Calendar, never inferred from mail).
 * sourceRef.providerMessageId carries the calendar event id.
 */
export const EventSignalSchema = z.object({
  ...signalBase,
  kind: z.literal("event"),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime().optional(),
  location: z.string(),
  detail: z.string(),
  note: z.string(),
});
export type EventSignal = z.infer<typeof EventSignalSchema>;

/** Delivery / dispatch progress from a carrier or merchant. `windowLabel` is display copy, `expiry` the contract. */
export const DeliverySignalSchema = z.object({
  ...signalBase,
  kind: z.literal("delivery"),
  carrier: z.string(),
  windowLabel: z.string(),
  detail: z.string(),
  note: z.string(),
});
export type DeliverySignal = z.infer<typeof DeliverySignalSchema>;

/**
 * Account-security event: a sign-in from a new device, a password or recovery change, a token or
 * permission grant. Proactive because acting late is the whole risk. Carries no code unless the
 * mail actually contains one, in which case `sensitive` is set and the value stays behind reveal.
 */
export const SecuritySignalSchema = z.object({
  ...signalBase,
  kind: z.literal("security"),
  /** What happened, in one deterministic word — the client picks its own copy and iconography. */
  event: z.enum(["sign_in", "password", "device", "permission", "recovery", "other"]),
  /** The service the alert is about, when the sender identifies it ("Google", "GitHub"). */
  service: z.string(),
  detail: z.string(),
  note: z.string(),
});
export type SecuritySignal = z.infer<typeof SecuritySignalSchema>;

/**
 * Quick Glance: fetched ON DEMAND from the Gmail/Calendar source when a
 * Live Now item is opened; never persisted. Codes are still revealed only
 * through revealOtpCode (Class 1).
 */
export const SignalDetailSchema = z.object({
  signalId: z.string(),
  title: z.string(),
  subject: z.string(),
  from: z.string(),
  receivedAt: z.iso.datetime(),
  facts: z.array(z.object({ label: z.string(), value: z.string() })),
  links: z.array(z.object({ label: z.string(), url: z.string() })),
  /** Short useful excerpt from the original (bounded, transient). */
  excerpt: z.string(),
  openOriginalUrl: z.string(),
});
export type SignalDetail = z.infer<typeof SignalDetailSchema>;

/**
 * Renewal / upcoming charge / cancellation or payment deadline / price change (2026-09-06).
 * Proactive: shown while the decision window is open; never tidied. `dueAt` only when the
 * mail states a parsable date — otherwise the item lives 14 days from receipt.
 */
export const RenewalSignalSchema = z.object({
  ...signalBase,
  kind: z.literal("renewal"),
  merchant: z.string(),
  /** Short human label: "Renews 12 Sep" · "Upcoming charge" · "Cancel by Friday" · "Price change". */
  whatLabel: z.string(),
  dueAt: z.iso.datetime().optional(),
  detail: z.string(),
  note: z.string(),
});
export type RenewalSignal = z.infer<typeof RenewalSignalSchema>;

export const SignalSchema = z.discriminatedUnion("kind", [
  RenewalSignalSchema,
  OtpSignalSchema,
  SecuritySignalSchema,
  FlightSignalSchema,
  ReservationSignalSchema,
  EventSignalSchema,
  DeliverySignalSchema,
]);
export type Signal = z.infer<typeof SignalSchema>;
