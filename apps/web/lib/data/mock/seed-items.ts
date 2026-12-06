import { z } from "zod";
import {
  ActivityEventSchema,
  CalendarDaySchema,
  ReviewItemSchema,
  SignalSchema,
  TidyPlanSchema,
  TodaySummarySchema,
  UserProfileSchema,
  WaitingItemSchema,
  type ActivityEvent,
  type CalendarDay,
  type ReviewItem,
  type Signal,
  type TidyPlan,
  type TodaySummary,
  type UserProfile,
  type WaitingItem,
} from "@xaviour/core/schemas";

const ref = (id: string, sender: string, at: string) => ({
  providerMessageId: id,
  providerConversationId: `${id}-thread`,
  sender,
  receivedAt: at,
});

/** The demo account's user (per the 7.3 prototype's identity treatment). */
export const seedUser: UserProfile = UserProfileSchema.parse({
  firstName: "Alexander",
  fullName: "Alexander",
  initials: "C",
});

export const seedSummary: TodaySummary = TodaySummarySchema.parse({
  dayLabel: "Thursday · 30 July · Evening decision brief",
  messagesUnderstood: 61,
  handledQuietly: 58,
  agentStatus: "Agents quiet",
});

export const seedWaiting: WaitingItem[] = z.array(WaitingItemSchema).parse([
  {
    waitingId: "w-diagram",
    direction: "owed_to_you",
    state: "watching",
    aging: "warming",
    counterpart: { personId: "p-marcus", name: "Marcus Webb", role: "Customer architecture", initials: "MW" },
    subject: "Updated customer architecture diagram",
    narrative:
      "The architecture diagram has been quiet for three days. Your workshop is still protected, so Xaviour is waiting rather than creating noise.",
    waitingSince: "2026-07-28T14:20:00Z",
    nextStep: { at: "2026-07-31T11:00:00Z", description: "A polite nudge will be brought to you only if nothing arrives." },
    draftedNudge:
      "Hi Marcus — quick nudge on the updated architecture diagram for the workshop. Anything you need from me to finish it?",
    draftedEscalation:
      "Hi Marcus — the workshop is tomorrow and I still need the updated diagram. Can you send whatever you have today so we stay on track?",
    sourceRef: ref("m-0961", "marcus.webb@nordstack.example", "2026-07-28T14:20:00Z"),
  },
  {
    waitingId: "w-demo-access",
    direction: "you_owe",
    state: "watching",
    aging: "calm",
    counterpart: { personId: "p-elena", name: "Elena Petrova", role: "Customer · Active demo", initials: "EP" },
    subject: "Demo access confirmation",
    narrative:
      "Confirmation drafted. Surfaces at 09:00 tomorrow if still unresolved — you do not need to remember it.",
    waitingSince: "2026-07-30T08:30:00Z",
    nextStep: { at: "2026-07-31T09:00:00Z", description: "Drafted confirmation surfaces in Today if still unresolved." },
    draftedNudge:
      "Hi Elena — your demo access is confirmed and live through Friday. Login details are in the portal invite; shout if anything blocks you.",
    sourceRef: ref("m-1075", "elena.petrova@bramwell.example", "2026-07-30T08:30:00Z"),
  },
  {
    waitingId: "w-proposal-feedback",
    direction: "owed_to_you",
    state: "watching",
    aging: "overdue",
    counterpart: { personId: "p-jonas", name: "Jonas Lindqvist", role: "Enterprise · Procurement", initials: "JL" },
    subject: "Proposal feedback before the renewal window",
    narrative:
      "Jonas promised feedback six days ago and the renewal window closes Monday. Silence is now costing you options, so a firmer nudge is justified.",
    waitingSince: "2026-07-25T09:00:00Z",
    nextStep: { at: "2026-07-31T17:00:00Z", description: "Escalation drafted — goes only when you approve it." },
    draftedNudge:
      "Hi Jonas — checking in on the proposal feedback. The renewal window closes Monday, so anything you can share this week keeps all options open.",
    draftedEscalation:
      "Hi Jonas — I need your feedback today to hold the renewal terms. If it is easier, I can take fifteen minutes on a call this afternoon.",
    sourceRef: ref("m-0912", "jonas.lindqvist@aviatra.example", "2026-07-25T09:00:00Z"),
  },
]);

export const seedReviews: ReviewItem[] = z.array(ReviewItemSchema).parse([
  {
    reviewId: "r-attachment",
    state: "open",
    subject: "Amara Osei · Customer case study",
    reason: "Two possible attachments matched the request",
    question: "Which architecture should I send?",
    narrative:
      "Amara asked for “the revised architecture.” I found two current files with equally plausible names. Sending the wrong one could expose internal notes, so I paused.",
    confidence: 44,
    evidence: "Both files were updated this week and both match the thread's naming.",
    choices: [
      { key: "customer-pdf", label: "Customer-safe PDF", lead: "Architecture-v8-customer.pdf", detail: "No internal annotations. Exported yesterday." },
      { key: "working-export", label: "Working design export", lead: "Architecture-v8-review.pdf", detail: "Includes two yellow internal comments." },
      { key: "ask-amara", label: "Ask Amara which one", lead: "One-line clarification", detail: "Costs a reply cycle, but removes all risk of exposure." },
    ],
    sourceRef: ref("m-1088", "amara.osei@calder.example", "2026-07-30T10:15:00Z"),
  },
  {
    reviewId: "r-audience",
    state: "open",
    subject: "Jonas Lindqvist · Executive proposal",
    reason: "The intended audience is unclear",
    question: "Should this stay technical or become executive?",
    narrative:
      "Jonas asked whether the proposal is “ready to send,” but the thread mentions both the CTO and the procurement lead. The right framing depends on who receives it first.",
    confidence: 51,
    evidence: "The thread names two different first readers with different needs.",
    choices: [
      { key: "executive-first", label: "Executive-first version", lead: "Lead with outcomes", detail: "Use business impact, then one architecture slide." },
      { key: "technical-first", label: "Technical-first version", lead: "Lead with architecture", detail: "Keep the detail for a CTO-led review." },
      { key: "ask-jonas", label: "Ask Jonas who reads it first", lead: "One-line clarification", detail: "Settles the framing without guessing the audience." },
    ],
    sourceRef: ref("m-1093", "jonas.lindqvist@aviatra.example", "2026-07-30T11:35:00Z"),
  },
]);

export const seedActivity: ActivityEvent[] = z.array(ActivityEventSchema).parse([
  {
    activityId: "a-newsletters",
    kind: "archived",
    action: "Archived 34 newsletters and digests",
    reasoning: "No direct questions, commitments or relationship signals were found.",
    occurredAt: "2026-07-30T06:41:00Z",
    itemCount: 34,
    undoable: true,
    undone: false,
    agent: "Cleanup",
    sourceRefs: [ref("m-batch-news", "various", "2026-07-30T06:41:00Z")],
  },
  {
    activityId: "a-receipts",
    kind: "filed",
    action: "Filed 13 receipts and confirmations",
    reasoning: "Payment providers and SaaS invoices were classified and stored for retrieval.",
    occurredAt: "2026-07-30T06:41:00Z",
    itemCount: 13,
    undoable: true,
    undone: false,
    agent: "Cleanup",
    sourceRefs: [ref("m-batch-receipts", "various", "2026-07-30T06:41:00Z")],
  },
  {
    activityId: "a-followup",
    kind: "drafted",
    action: "Prepared a follow-up for Marcus",
    reasoning: "The architecture diagram has been outstanding for three days. Nothing has been sent.",
    occurredAt: "2026-07-30T14:12:00Z",
    itemCount: 1,
    undoable: true,
    undone: false,
    agent: "Follow-up",
    sourceRefs: [ref("m-0961", "marcus.webb@nordstack.example", "2026-07-28T14:20:00Z")],
  },
  {
    activityId: "a-calendar",
    kind: "protected",
    action: "Protected two calendar conflicts",
    reasoning: "Low-priority meeting requests were held rather than accepted automatically.",
    occurredAt: "2026-07-30T15:03:00Z",
    itemCount: 2,
    undoable: true,
    undone: false,
    agent: "Triage",
    sourceRefs: [ref("m-invites", "various", "2026-07-30T15:03:00Z")],
  },
  {
    activityId: "a-muted",
    kind: "muted",
    action: "Muted 4 CC-only storms",
    reasoning: "No question, promise or decision in these threads is directed at you.",
    occurredAt: "2026-07-29T18:22:00Z",
    itemCount: 4,
    undoable: true,
    undone: false,
    agent: "Cleanup",
    sourceRefs: [ref("m-cc", "various", "2026-07-29T18:22:00Z")],
  },
]);

export const seedSignals: Signal[] = z.array(SignalSchema).parse([
  {
    kind: "otp",
    signalId: "s-otp",
    title: "Meridian Bank login code",
    typeLabel: "Security code · just now",
    meta: "Arrived at 23:18 · expires in about 9 minutes.",
    alert: "new",
    icon: "🔐",
    // Relative so the demo code is always live (a fixed past date would be filtered out as expired).
    expiresAt: new Date(Date.now() + 9 * 60e3).toISOString(),
    createdAt: "2026-07-30T23:18:00Z",
    summary: "Your Meridian Bank login code",
    expiry: { at: new Date(Date.now() + 9 * 60e3).toISOString(), basis: "policy" },
    sensitive: { kind: "code", label: "Security code" },
    note: "Never filed, never searchable later. It disappears when it expires.",
    sourceRef: ref("m-otp", "no-reply@meridianbank.example", "2026-07-30T23:18:00Z"),
  },
  {
    kind: "flight",
    signalId: "s-flight",
    title: "Dublin → London · BA-832",
    typeLabel: "Flight · Friday",
    meta: "Fri 07:35 · Terminal 2 · seat 14C · check-in opens Thursday 07:35.",
    alert: "new",
    icon: "✈️",
    carrier: "British Airways",
    flightNumber: "BA-832",
    route: "DUB → LHR",
    departsAt: "2026-07-31T07:35:00Z",
    createdAt: "2026-07-28T19:02:00Z",
    summary: "Dublin to London, BA-832",
    expiry: { at: "2026-07-31T07:35:00Z", basis: "stated" },
    detail: "Boarding pass becomes available after check-in.",
    note: "This will surface automatically Thursday evening — no searching or filing.",
    tripGroup: "trip-london",
    sourceRef: ref("m-flight", "confirmations@ba.com", "2026-07-28T19:02:00Z"),
  },
  {
    kind: "reservation",
    signalId: "s-hotel",
    title: "Hotel Riverside London",
    typeLabel: "Stay · upcoming",
    meta: "Check-in Friday after 15:00 · one room · breakfast included.",
    alert: "none",
    icon: "🏨",
    venue: "12 Riverside Walk, London",
    detail: "Booking reference and directions are ready.",
    note: "Travel objects stay together and disappear when the trip is over.",
    tripGroup: "trip-london",
    createdAt: "2026-07-28T19:40:00Z",
    summary: "Riverside Hotel booking confirmed",
    expiry: { at: null, basis: "none" },
    sourceRef: ref("m-hotel", "bookings@riversidehotels.example", "2026-07-28T19:40:00Z"),
  },
]);

export const seedCalendar: CalendarDay = CalendarDaySchema.parse({
  dayLabel: "Thursday · 30 July",
  headline: "Your Thursday, told straight.",
  summary:
    "Light day: two commitments, one protected block, and I kept two meeting requests off it. Friday is the London flight — pack tonight.",
  items: [
    { itemId: "c-deep-work", kind: "protected", timeLabel: "09:00 – 11:00", title: "Deep work — protected", narrative: "I declined-held two low-priority invites that wanted this block. They wait in Review if you disagree." },
    { itemId: "c-catchup", kind: "meeting", timeLabel: "11:00 · 45 min", title: "Accelerator catch-up", narrative: "Priya confirmed the panel for next week — the prep notes from her relationship memory are attached to this event." },
    { itemId: "c-deck", kind: "review", timeLabel: "15:30 · 25 min", title: "Deck review for Sofia", narrative: "The hold I proposed is exactly enough for the three changed slides. The deck is already attached." },
    { itemId: "c-evening", kind: "empty", timeLabel: "Evening", title: "Nothing. Genuinely.", narrative: "Check-in for BA-832 opens at 07:35 tomorrow. I will surface the boarding pass in Signals." },
  ],
  whyNote: "A calendar is a story, not a grid. Open the grid only when negotiating time.",
});

export const seedTidyPlan: TidyPlan = TidyPlanSchema.parse({
  itemsUnderstood: 87,
  safeToTidy: 59,
  items: [
    {
      tidyId: "t-newsletters",
      title: "Archive 34 newsletters and digests",
      detail: "Read already, repeated, or low-value updates.",
      status: "safe",
      glyph: "▣",
      tone: "green",
      done: false,
    },
    {
      tidyId: "t-receipts",
      title: "File 13 receipts and confirmations",
      detail: "Attachments saved; bookings remain available as live objects.",
      status: "safe",
      glyph: "▤",
      tone: "blue",
      done: false,
    },
    {
      tidyId: "t-cc-storms",
      title: "Mute 6 CC-only storms",
      detail: "No question, promise or decision is directed at you.",
      status: "safe",
      glyph: "⌁",
      tone: "amber",
      done: false,
    },
    {
      tidyId: "t-promises",
      title: "Track 4 promises quietly",
      detail: "I'll surface them only when silence becomes actionable.",
      status: "watching",
      glyph: "◉",
      tone: "violet",
      done: false,
    },
    {
      tidyId: "t-ambiguous",
      title: "Send 2 ambiguous items to Review",
      detail: "I found conflicting context, so I stopped instead of guessing.",
      status: "review",
      glyph: "→",
      tone: "gray",
      done: false,
    },
  ],
});

/** Class 1: the OTP value lives here only, keyed by signal id — never inside a Signal object. */
export const seedOtpCodes: Record<string, string> = {
  "s-otp": "731 546",
};
